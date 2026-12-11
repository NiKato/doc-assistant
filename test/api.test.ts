import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiHandler, Limiter } from "../server/app";
import { loadServerConfig, parseKeys } from "../server/config";
import { loadConfig } from "../src/config";
import { extractionResultsToCsv } from "../src/extraction/export";
import { MemoryTraceSink } from "../src/observability/trace";
import { createService } from "../src/service";
import { FakeLlm } from "./helpers";

const USER = "user-key-0123456789abcdefghij";
const ADMIN = "admin-key-0123456789abcdefghij";
const POLICY_TEXT = `# Clean Desk Policy

Owner: Workplace team. Effective date: 2026-03-01. Applies to all employees.

Lock your screen whenever you leave your desk. Questions: desk@example.com`;
const POLICY_RECORD = {
  title: "Clean Desk Policy",
  owner_team: "Workplace team",
  effective_date: "2026-03-01",
  applies_to: ["all employees"],
  obligations: [{ requirement: "Lock your screen", deadline: null, evidence: "Lock your screen whenever you leave your desk." }],
  contact_email: "desk@example.com",
};

let dir: string;
let server: Server;
let base: string;
let llm: FakeLlm;
let logs: Record<string, unknown>[];

async function start(env: Record<string, string> = {}, llmUp = true) {
  const app = loadConfig({
    LLM_PROVIDER: "ollama",
    OLLAMA_MODEL: "m",
    EMBEDDING_PROVIDER: "local",
    DOCS_DIR: join(dir, "docs"),
    INDEX_PATH: join(dir, "index.json"),
    TRACE_LOG_PATH: join(dir, "traces.jsonl"),
    INGEST_REPORT_DIR: join(dir, "reports"),
    AUDIT_LOG_DIR: join(dir, "audit"),
  });
  const service = createService(app, { llm, sink: new MemoryTraceSink() });
  await service.sync();
  const serverConfig = loadServerConfig(app, { API_KEYS: `anna:${USER}`, ADMIN_API_KEYS: `ops:${ADMIN}`, ...env });
  logs = [];
  server = createServer(createApiHandler({ service, app, server: serverConfig, checkLlm: async () => llmUp, log: (l) => logs.push(l) }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const call = (path: string, init: RequestInit & { key?: string } = {}) =>
  fetch(base + path, {
    ...init,
    headers: { ...(init.key ? { authorization: `Bearer ${init.key}` } : {}), ...(init.headers as Record<string, string>) },
  });
const postJson = (path: string, body: unknown, key = USER) =>
  call(path, { method: "POST", key, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "api-test-"));
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "docs", "vacation.md"), "# Vacation\n\nEmployees get 22 days of paid vacation per year.");
  await writeFile(join(dir, "docs", "parking.md"), "# Parking\n\nParking is free in the garage.");
  llm = new FakeLlm([]);
});
afterEach(async () => {
  await new Promise((r) => server?.close(r));
  await rm(dir, { recursive: true, force: true });
});

describe("auth and routing", () => {
  it("requires a key, and admin routes require an admin key", async () => {
    await start();
    expect((await postJson("/ask", { question: "x" }, "wrong-key-0123456789abcdef")).status).toBe(401);
    expect((await call("/ask", { method: "POST" })).status).toBe(401);
    expect((await call("/admin/reindex", { method: "POST", key: USER })).status).toBe(403);
    expect((await call("/nope", { key: USER })).status).toBe(404);
    expect((await call("/ask", { key: USER })).status).toBe(405);
  });

  it("refuses to start without keys and rejects short keys", () => {
    const app = loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local" });
    expect(() => loadServerConfig(app, {})).toThrow(/does not run without authentication/);
    expect(() => parseKeys("anna:short", "API_KEYS")).toThrow(/shorter than 24/);
    expect(parseKeys(`a:${USER}, b:${ADMIN}`, "API_KEYS").map((k) => k.label)).toEqual(["a", "b"]);
  });

  it("health shows details only to key holders, and 503 when the model server is down", async () => {
    await start({}, false);
    const anon = await call("/health");
    expect(anon.status).toBe(503);
    expect(await anon.json()).toEqual({ status: "degraded" });
    const detailed = await (await call("/health", { key: USER })).json();
    expect(detailed).toMatchObject({ status: "degraded", index: { ok: true }, llm: { ok: false, provider: "ollama" } });
  });

  it("logs who called what without the question text", async () => {
    await start();
    await postJson("/ask", { question: "" });
    const line = logs.find((l) => l["path"] === "/ask")!;
    expect(line).toMatchObject({ method: "POST", user: "anna", status: 400 });
    expect(JSON.stringify(logs)).not.toContain("question");
  });
});

describe("/ask", () => {
  it("returns a verified answer", async () => {
    llm = new FakeLlm([
      {
        interpretations: ["vacation days"],
        status: "answered",
        answer: "22 days.",
        citations: [{ chunk_id: "vacation.md#0", quote: "22 days of paid vacation" }],
        clarifying_question: null,
        missing_information: null,
      },
    ]);
    await start();
    const res = await postJson("/ask", { question: "How many vacation days?" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "answered", answer: "22 days.", citations: [{ chunkId: "vacation.md#0" }] });
  });

  it("maps input problems to 400 and bad JSON to INVALID_JSON", async () => {
    await start();
    expect((await postJson("/ask", { question: "" })).status).toBe(400);
    expect((await postJson("/ask", { q: "x" })).status).toBe(400);
    const bad = await call("/ask", { method: "POST", key: USER, body: "{not json" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "INVALID_JSON" });
  });

  it("rejects bodies over the size limit", async () => {
    await start({ API_MAX_BODY_MB: "1" });
    const res = await postJson("/ask", { question: "x".repeat(1_100_000) });
    expect(res.status).toBe(413);
  });
});

describe("/extract", () => {
  it("extracts from JSON text and from an uploaded file", async () => {
    llm = new FakeLlm([POLICY_RECORD, POLICY_RECORD]);
    await start();
    const fromText = await postJson("/extract?kind=policy", { text: POLICY_TEXT });
    expect(fromText.status).toBe(200);
    expect(await fromText.json()).toMatchObject({ status: "ok", data: { owner_team: "Workplace team" } });

    const upload = await call("/extract?kind=policy&filename=clean-desk.md", { method: "POST", key: USER, body: POLICY_TEXT });
    expect(await upload.json()).toMatchObject({ status: "ok", data: { contact_email: "desk@example.com" } });
  });

  it("explains a missing filename, an unknown kind and an unsupported file type", async () => {
    await start();
    const noName = await call("/extract?kind=policy", { method: "POST", key: USER, body: "x" });
    expect(await noName.json()).toMatchObject({ code: "INPUT", message: expect.stringMatching(/filename/) });
    expect((await postJson("/extract?kind=recipe", { text: "x" })).status).toBe(400);
    const exe = await call("/extract?kind=policy&filename=a.exe", { method: "POST", key: USER, body: "x" });
    expect(exe.status).toBe(400);
    expect(await exe.json()).toMatchObject({ status: "error", code: "INPUT" });
  });

  it("batch-exports CSV with one row per obligation, and keeps failed files visible", async () => {
    llm = new FakeLlm([POLICY_RECORD]);
    await start();
    const res = await postJson("/extract/batch?format=csv", {
      kind: "policy",
      files: [
        { filename: "clean-desk.md", base64: Buffer.from(POLICY_TEXT).toString("base64") },
        { filename: "virus.exe", base64: Buffer.from("x").toString("base64") },
      ],
    });
    expect(res.headers.get("content-type")).toMatch(/text\/csv/);
    const lines = (await res.text()).trim().split("\r\n");
    expect(lines[0]).toBe(
      "file,status,issues,title,owner_team,effective_date,applies_to,contact_email,obligations.requirement,obligations.deadline,obligations.evidence",
    );
    expect(lines[1]).toContain("clean-desk.md,ok,,Clean Desk Policy");
    expect(lines[2]).toMatch(/^virus\.exe,error,"INPUT: Unsupported file type/);
  });

  it("limits batch size", async () => {
    await start({ API_MAX_BATCH_FILES: "1" });
    const f = { filename: "a.md", base64: "eA==" };
    expect((await postJson("/extract/batch", { kind: "policy", files: [f, f] })).status).toBe(400);
  });
});

describe("/admin/reindex", () => {
  it("syncs the folder and serves the new index right away", async () => {
    await start();
    await rm(join(dir, "docs", "parking.md"));
    const res = await call("/admin/reindex", { method: "POST", key: ADMIN });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ mode: "incremental", removed: ["parking.md"], unchanged: 1 });
  });
});

describe("transparency", () => {
  it("lists the documents the assistant answers from, to key holders only", async () => {
    await start();
    expect((await call("/documents")).status).toBe(401);
    const body = (await (await call("/documents", { key: USER })).json()) as { files: { source: string; chunks: number }[]; chunks: number };
    expect(body.files.map((f) => f.source).sort()).toEqual(["parking.md", "vacation.md"]);
    expect(body.files.every((f) => f.chunks > 0)).toBe(true);
  });

  it("states where documents and questions are processed", async () => {
    await start();
    expect(await (await call("/health", { key: USER })).json()).toMatchObject({ dataLocation: { mode: "self-hosted", processors: ["Ollama at localhost"] } });
    const { dataLocation } = await import("../server/app");
    const cloud = loadConfig({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "k", ANTHROPIC_MODEL: "m", EMBEDDING_PROVIDER: "voyage", VOYAGE_API_KEY: "v", VOYAGE_MODEL: "m" });
    expect(dataLocation(cloud)).toEqual({ mode: "cloud", processors: ["Anthropic (answers)", "Voyage AI (search)"] });
  });

  it("returns 422 for a file that can't be parsed, not a server error", async () => {
    await start();
    const res = await call("/extract?kind=policy&filename=broken.pdf", { method: "POST", key: USER, body: "%PDF-1.7 not a pdf" });
    expect(res.status).toBe(422);
  });

  it("answers include what was searched and the relevance cutoff", async () => {
    await start();
    const res = await postJson("/ask", { question: "sourdough bread recipe" });
    const body = (await res.json()) as { status: string; cutoff: number; retrieved: { source: string }[] };
    expect(body.status).toBe("insufficient_context");
    expect(typeof body.cutoff).toBe("number");
    expect(body.retrieved[0]!.source).toMatch(/\.md$/);
  });
});

describe("web page", () => {
  it("serves the page, script and styles without a key, with a strict content policy", async () => {
    await start();
    const page = await call("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(await page.text()).toContain('<script src="/ui/app.js" defer></script>');
    expect((await call("/ui/app.js")).headers.get("content-type")).toMatch(/javascript/);
    expect((await call("/ui/app.css")).headers.get("content-type")).toMatch(/text\/css/);
    expect((await call("/ui/../config.ts")).status).toBe(404);
    expect((await call("/ui/other.js")).status).toBe(404);
  });

  it("never inserts server text as HTML", async () => {
    const { readFile } = await import("node:fs/promises");
    const js = await readFile(join(import.meta.dirname, "..", "server", "ui", "app.js"), "utf8");
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it("health lists the extraction kinds for the page's dropdown", async () => {
    await start();
    expect(await (await call("/health", { key: USER })).json()).toMatchObject({ extractionKinds: ["policy", "contract", "invoice", "custom"] });
  });

  it("batch JSON can include the CSV export so a download needs no second run", async () => {
    llm = new FakeLlm([POLICY_RECORD]);
    await start();
    const res = await postJson("/extract/batch?format=json&csv=1", {
      kind: "policy",
      files: [{ filename: "clean-desk.md", base64: Buffer.from(POLICY_TEXT).toString("base64") }],
    });
    const body = (await res.json()) as { counts: unknown; csv: string };
    expect(body.counts).toEqual({ ok: 1, incomplete: 0, invalid: 0, error: 0 });
    expect(body.csv).toMatch(/^file,status,issues,title/);
  });
});

describe("Limiter", () => {
  it("runs up to the limit, queues the rest, and rejects when the queue is full", async () => {
    const limiter = new Limiter(1, 1);
    let release!: () => void;
    const first = limiter.run(() => new Promise<string>((r) => (release = () => r("a"))));
    const second = limiter.run(async () => "b");
    expect(limiter.stats).toMatchObject({ active: 1, queued: 1 });
    await expect(limiter.run(async () => "c")).rejects.toMatchObject({ status: 503, code: "BUSY" });
    release();
    expect(await Promise.all([first, second])).toEqual(["a", "b"]);
    expect(limiter.stats).toMatchObject({ active: 0, queued: 0 });
  });
});

describe("CSV export", () => {
  it("quotes cells and neutralizes spreadsheet formulas", () => {
    const csv = extractionResultsToCsv([
      { file: "a.md", result: { status: "ok", attempts: 1, traceId: "t", data: { title: '=HYPERLINK("x")', note: "a, b" } } },
    ]);
    expect(csv).toBe('file,status,issues,title,note\r\na.md,ok,,"\'=HYPERLINK(""x"")","a, b"\r\n');
  });
});
