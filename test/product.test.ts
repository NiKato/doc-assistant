/**
 * Product modules: document versions and lifecycle (add, replace, archive, restore, delete), configurable
 * extraction fields with per-field checks, and the admin API (documents, audit log, eval runs).
 * Deterministic: local hash embedder, scripted model, a fake eval runner.
 */
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiHandler } from "../server/app";
import { loadServerConfig } from "../server/config";
import { EvalJobs, type Spawner } from "../server/evalJobs";
import { loadConfig } from "../src/config";
import { extract } from "../src/extraction/extract";
import { extractionResultsToCsv } from "../src/extraction/export";
import { buildFieldSpec, checkFields, dateInQuote, tidyQuotes, type CustomRecord } from "../src/extraction/fields";
import { resolveSpec } from "../src/extraction/schemas";
import { safeSource } from "../src/library/library";
import { MemoryAuditSink } from "../src/observability/audit";
import { MemoryTraceSink } from "../src/observability/trace";
import { createService } from "../src/service";
import { JsonVectorStore } from "../src/store/vectorStore";
import { FakeLlm, newTrace } from "./helpers";

let dir: string;
let audit: MemoryAuditSink;

const appConfig = () =>
  loadConfig({
    LLM_PROVIDER: "ollama",
    OLLAMA_MODEL: "m",
    EMBEDDING_PROVIDER: "local",
    DOCS_DIR: join(dir, "docs"),
    INDEX_PATH: join(dir, "index.json"),
    TRACE_LOG_PATH: join(dir, "traces.jsonl"),
    INGEST_REPORT_DIR: join(dir, "reports"),
    AUDIT_LOG_DIR: join(dir, "audit"),
  });
const makeService = (llm = new FakeLlm([])) => createService(appConfig(), { llm, sink: new MemoryTraceSink(), audit });
const indexTexts = async () => {
  const raw = JSON.parse(await readFile(join(dir, "index.json"), "utf8")) as { entries: { chunk: { text: string; source: string } }[] };
  return raw.entries.map((e) => `${e.chunk.source}: ${e.chunk.text}`).join("\n");
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "product-test-"));
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "docs", "vacation.md"), "# Vacation\n\nEmployees get 22 days of paid vacation per year.");
  await writeFile(join(dir, "docs", "parking.md"), "# Parking\n\nParking is free in the garage.");
  audit = new MemoryAuditSink();
});
afterEach(async () => {
  await chmod(join(dir, "docs"), 0o755).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

describe("document versions", () => {
  it("gives each document a stable id and version 1, and keeps both when nothing changed", async () => {
    const svc = makeService();
    await svc.sync();
    const first = (await svc.documents()).files!;
    expect(first.map((f) => f.version)).toEqual([1, 1]);
    expect(first.every((f) => /^doc_[0-9a-f]{12}$/.test(f.docId!))).toBe(true);
    await svc.sync();
    const again = (await svc.documents()).files!;
    expect(again.map((f) => [f.docId, f.version])).toEqual(first.map((f) => [f.docId, f.version]));
  });

  it("a changed file becomes version 2 with the same id, and the old text stops being searchable", async () => {
    const svc = makeService();
    await svc.sync();
    const before = (await svc.documents()).files!.find((f) => f.source === "vacation.md")!;
    await writeFile(join(dir, "docs", "vacation.md"), "# Vacation\n\nEmployees get 25 days of paid vacation per year.");
    await svc.sync();
    const after = (await svc.documents()).files!.find((f) => f.source === "vacation.md")!;
    expect(after.docId).toBe(before.docId);
    expect(after.version).toBe(2);
    expect(after.previousVersions).toEqual([{ version: 1, indexedAt: before.indexedAt }]);
    const texts = await indexTexts();
    expect(texts).toContain("25 days");
    expect(texts).not.toContain("22 days");
  });

  it("does not index files under hidden folders such as .archive", async () => {
    await mkdir(join(dir, "docs", ".archive"));
    await writeFile(join(dir, "docs", ".archive", "old.md"), "# Old\n\nThe old rule was 10 days.");
    const svc = makeService();
    await svc.sync();
    expect((await svc.documents()).files!.map((f) => f.source)).toEqual(["parking.md", "vacation.md"]);
  });
});

describe("document lifecycle", () => {
  it("upload adds a document, and uploading the same path again replaces it as a new version", async () => {
    const svc = makeService();
    await svc.sync();
    const added = await svc.uploadDocument("policies/expenses.md", Buffer.from("# Expenses\n\nSubmit receipts within 30 days."));
    expect(added).toMatchObject({ source: "policies/expenses.md", replaced: false, indexed: true });
    const replaced = await svc.uploadDocument("policies/expenses.md", Buffer.from("# Expenses\n\nSubmit receipts within 14 days."));
    expect(replaced).toMatchObject({ replaced: true, indexed: true });
    const rec = (await svc.documents()).files!.find((f) => f.source === "policies/expenses.md")!;
    expect(rec.version).toBe(2);
    expect(await indexTexts()).not.toContain("30 days");
    expect(audit.records.filter((r) => r.type === "document").map((r) => (r as { action: string }).action)).toEqual(["add", "replace"]);
  });

  it("an upload that can't be parsed is saved but reported, not indexed", async () => {
    const svc = makeService();
    await svc.sync();
    const r = await svc.uploadDocument("broken.pdf", Buffer.from("not a pdf"));
    expect(r).toMatchObject({ indexed: false });
    expect(r.failure).toBeTruthy();
    expect((await svc.documents()).files!.map((f) => f.source)).not.toContain("broken.pdf");
  });

  it("archive removes a document from answers but keeps the file; restore brings it back", async () => {
    const svc = makeService();
    await svc.sync();
    await svc.archiveDocument("parking.md");
    let docs = await svc.documents();
    expect(docs.files!.map((f) => f.source)).toEqual(["vacation.md"]);
    expect(docs.archived).toMatchObject([{ source: "parking.md", version: 1, title: "Parking", status: "archived" }]);
    expect(await indexTexts()).not.toContain("Parking is free");
    await access(join(dir, "docs", ".archive", "parking.md"));

    await svc.restoreDocument("parking.md");
    docs = await svc.documents();
    expect(docs.files!.map((f) => f.source)).toEqual(["parking.md", "vacation.md"]);
    expect(docs.archived).toEqual([]);
    expect(await indexTexts()).toContain("Parking is free");
  });

  it("delete removes the file for good; deleting the last document leaves an empty index, not a stale one", async () => {
    const svc = makeService();
    await svc.sync();
    await svc.deleteDocument("parking.md");
    await svc.archiveDocument("vacation.md");
    await svc.deleteDocument("vacation.md"); // from the archive
    const docs = await svc.documents();
    expect(docs.chunks).toBe(0);
    expect(docs.files).toEqual([]);
    expect(docs.archived).toEqual([]);
    await expect(svc.deleteDocument("vacation.md")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects paths outside the folder, hidden paths and unsupported types", () => {
    expect(safeSource("policies/a.md")).toBe("policies/a.md");
    expect(safeSource("policies\\a.md")).toBe("policies/a.md");
    for (const bad of ["../a.md", "/etc/passwd.md", ".archive/a.md", "a/../../b.md", "virus.exe", "", "C:/x.md"]) {
      expect(() => safeSource(bad), bad).toThrow();
    }
  });

  it("reports a read-only documents folder clearly and changes nothing", async () => {
    const svc = makeService();
    await svc.sync();
    await chmod(join(dir, "docs"), 0o555);
    await expect(svc.uploadDocument("new.md", Buffer.from("# New\n\ntext"))).rejects.toMatchObject({ code: "READ_ONLY" });
    expect(audit.records.at(-1)).toMatchObject({ type: "document", status: "error", error: { code: "READ_ONLY" } });
  });
});

const CONTRACT_TEXT = `Website Services Agreement

Between Brightfield Studio and Northwind Bakery Ltd.
This agreement takes effect on 1 March 2026.
The total project price is 5,800 EUR. Invoices are payable within 14 days of the invoice date.
Questions: hello@brightfield.example`;

const fields = [
  { name: "title", type: "string", required: true },
  { name: "parties", type: "list", required: true },
  { name: "effective_date", type: "date", required: true },
  { name: "total_amount", type: "number" },
  { name: "notice_period", type: "string", required: true },
  { name: "contact_email", type: "email" },
];
const good: CustomRecord = {
  title: { value: "Website Services Agreement", evidence: "Website Services Agreement" },
  parties: { value: ["Brightfield Studio", "Northwind Bakery Ltd."], evidence: ["Between Brightfield Studio", "Northwind Bakery Ltd."] },
  effective_date: { value: "2026-03-01", evidence: "This agreement takes effect on 1 March 2026." },
  total_amount: { value: 5800, evidence: "The total project price is 5,800 EUR." },
  notice_period: { value: "30 days", evidence: "Either party may end it with 30 days notice." },
  contact_email: { value: "hello@brightfield.example", evidence: "Questions: hello@brightfield.example" },
};

describe("configurable extraction fields", () => {
  it("rejects bad field definitions before any model call", () => {
    expect(() => buildFieldSpec("x", "", [])).toThrow(/at least one field/);
    expect(() => buildFieldSpec("x", "", [{ name: "Bad Name", type: "string" }])).toThrow(/lower_snake_case/);
    expect(() => buildFieldSpec("x", "", [{ name: "a", type: "money" }])).toThrow();
    expect(() => buildFieldSpec("x", "", [{ name: "a", type: "string" }, { name: "a", type: "date" }])).toThrow(/unique/);
    expect(() => resolveSpec("custom")).toThrow(/needs field definitions/);
    expect(() => resolveSpec("recipe")).toThrow(/kind must be one of/);
  });

  it("checks formats and evidence: bad date, foreign email, paraphrased quote, number not in its quote, quote count", () => {
    const spec = buildFieldSpec("c", "", fields);
    const bad: CustomRecord = {
      ...good,
      effective_date: { value: "2026-02-30", evidence: "This agreement takes effect on 1 March 2026." },
      contact_email: { value: "ceo@other.example", evidence: "Questions: hello@brightfield.example" },
      title: { value: "Website Services Agreement", evidence: "The Website Agreement" },
      total_amount: { value: 9500, evidence: "The total project price is 5,800 EUR." },
      parties: { value: ["Brightfield Studio", "Northwind Bakery Ltd."], evidence: ["Between Brightfield Studio"] },
      notice_period: { value: null, evidence: null },
    };
    const problems = checkFields(spec.fields, bad, CONTRACT_TEXT);
    expect(problems.get("effective_date")![0]).toMatch(/not a valid YYYY-MM-DD/);
    expect(problems.get("contact_email")![0]).toMatch(/does not appear in the document/);
    expect(problems.get("title")![0]).toMatch(/not an exact quote/);
    expect(problems.get("total_amount")![0]).toMatch(/9500 does not appear in its evidence/);
    expect(problems.get("parties")![0]).toMatch(/one evidence quote per item/);
    expect(problems.has("notice_period")).toBe(false); // missing is not a format problem: it is reported, not retried
  });

  it("feeds problems back and passes on the repaired attempt, with a per-field report", async () => {
    const spec = buildFieldSpec("c", "", fields.filter((f) => f.name !== "notice_period"));
    const { notice_period: _, ...rest } = good;
    const llm = new FakeLlm([{ ...rest, total_amount: { value: 9500, evidence: "The total project price is 5,800 EUR." } }, rest]);
    const r = await extract(spec, CONTRACT_TEXT, llm, newTrace().trace, 3);
    expect(r.status).toBe("ok");
    expect(r.attempts).toBe(2);
    expect(llm.requests[1]!.messages.at(-1)!.content).toContain("total_amount: 9500 does not appear in its evidence quote");
    expect(r.status === "ok" && r.fields!.every((f) => f.status === "ok")).toBe(true);
  });

  it("settles badly wrapped quotes in code, and never makes a wrong one pass", () => {
    const spec = buildFieldSpec("c", "", fields);
    const line = "Between Brightfield Studio and Northwind Bakery Ltd.";
    const parties = (value: string[], evidence: string[]) => tidyQuotes(spec.fields, { ...good, parties: { value, evidence } }, CONTRACT_TEXT).parties!.evidence;
    const two = ["Brightfield Studio", "Northwind Bakery Ltd."];
    expect(parties(two, [`"${line}"`, "null"])).toEqual([line, line]);
    expect(parties(two, [line])).toEqual([line, line]);
    expect(parties(two, [line, "Questions: hello@brightfield.example"])).toEqual([line, line]);
    // Not named in the quote, a quote that isn't in the document, or more quotes than items: left as given.
    expect(parties(["Brightfield Studio", "Acme"], [line, "null"])).toEqual([line, "null"]);
    expect(parties(two, ["Between Brightfield and others"])).toEqual(["Between Brightfield and others"]);
    expect(parties(["Brightfield Studio"], [line, line])).toEqual([line, line]);

    const title = (evidence: string) => tidyQuotes(spec.fields, { ...good, title: { value: "x", evidence } }, CONTRACT_TEXT).title!.evidence;
    expect(title("“Website Services Agreement”")).toBe("Website Services Agreement");
    expect(title("<document>\nWebsite Services Agreement")).toBe("Website Services Agreement");
    expect(tidyQuotes(spec.fields, { ...good, title: { value: "# Website Services Agreement", evidence: "Website Services Agreement" } }, CONTRACT_TEXT).title!.value).toBe("Website Services Agreement");
    const money = buildFieldSpec("c", "", [{ name: "total", type: "number" }, { name: "currency", type: "string" }]).fields;
    const currency = (value: string, quote: string) =>
      tidyQuotes(money, { total: { value: 5800, evidence: quote }, currency: { value, evidence: null } }, CONTRACT_TEXT).currency!.evidence;
    expect(currency("EUR", "The total project price is 5,800 EUR.")).toBe("The total project price is 5,800 EUR.");
    expect(currency("USD", "The total project price is 5,800 EUR.")).toBeNull();
    expect(currency("EUR", "Total: 5,800 EUR")).toBeNull(); // not a quote from the document
    expect(title('"Another Agreement"')).toBe('"Another Agreement"');
  });

  it("a date must be stated in its own quote, not worked out from it", () => {
    for (const q of ["effective 1 March 2026", "March 1st, 2026", "on 01.03.2026", "2026-03-01", "03/01/26", "ab dem 1. März 2026", "le 1 mars 2026", "20260301"])
      expect(dateInQuote("2026-03-01", q), q).toBe(true);
    for (const q of ["Payable within 21 days of the invoice date.", "March 2026", "on 1 March", "1 April 2026", "1 2026", "2 March 2026"])
      expect(dateInQuote("2026-03-01", q), q).toBe(false);
    expect(dateInQuote("2026-01-01", "from 1/1/2026")).toBe(true);

    const text = "Invoice 7. Payable within 21 days of the invoice date.";
    const spec = buildFieldSpec("c", "", [{ name: "due_date", type: "date" }]);
    const made = { due_date: { value: "2026-04-10", evidence: "Payable within 21 days of the invoice date." } };
    expect(checkFields(spec.fields, made, text).get("due_date")).toEqual(["the date 2026-04-10 is not stated in its evidence quote"]);
  });

  it("retries only the fields that failed, and keeps the checked ones even if the model sends them again", async () => {
    const spec = buildFieldSpec("c", "", fields.filter((f) => f.name !== "notice_period"));
    const { notice_period: _, ...right } = good;
    const wrong = { ...right, total_amount: { value: 9500, evidence: "The total project price is 5,800 EUR." } };
    const llm = new FakeLlm([wrong, { total_amount: right.total_amount, title: { value: "Changed", evidence: "Changed" } }]);
    const r = await extract(spec, CONTRACT_TEXT, llm, newTrace().trace, 3);
    expect(r).toMatchObject({ status: "ok", attempts: 2, data: right });
    const retry = llm.requests[1]!;
    expect(retry.messages.at(-1)!.content).toContain("only total_amount, corrected");
    expect(Object.keys((retry.schema as unknown as { shape: object }).shape)).toEqual(["total_amount"]);
    expect(retry.statedSchema).toBe(spec.schema); // the same prompt as before, so a local model doesn't read the document again
  });

  it("a required field the document doesn't state is 'incomplete', without a retry that would invite a guess", async () => {
    const spec = buildFieldSpec("c", "", fields);
    const llm = new FakeLlm([{ ...good, notice_period: { value: null, evidence: null } }]);
    const r = await extract(spec, CONTRACT_TEXT, llm, newTrace().trace, 3);
    expect(r).toMatchObject({ status: "incomplete", missing: ["notice_period"], attempts: 1 });
    expect(llm.requests).toHaveLength(1);
    if (r.status !== "incomplete") throw new Error();
    expect(r.fields.find((f) => f.name === "notice_period")).toMatchObject({ status: "missing", required: true });
  });

  it("values still wrong after every attempt are marked invalid field by field", async () => {
    const spec = buildFieldSpec("c", "", [{ name: "total_amount", type: "number" }, { name: "title", type: "string" }]);
    const out = { total_amount: { value: 1, evidence: "Price: 1 EUR" }, title: good.title };
    const r = await extract(spec, CONTRACT_TEXT, new FakeLlm([out, out]), newTrace().trace, 2);
    expect(r.status).toBe("invalid");
    if (r.status !== "invalid") throw new Error();
    expect(r.fields!.map((f) => [f.name, f.status])).toEqual([
      ["total_amount", "invalid"],
      ["title", "ok"],
    ]);
  });

  it("the contract template runs through the same checks", async () => {
    const spec = resolveSpec("contract");
    expect(spec.name).toBe("contract");
    const empty = Object.fromEntries((spec as ReturnType<typeof buildFieldSpec>).fields.map((f) => [f.name, { value: null, evidence: null }]));
    const r = await extract(spec, CONTRACT_TEXT, new FakeLlm([empty]), newTrace().trace, 2);
    expect(r).toMatchObject({ status: "incomplete", missing: ["title", "parties", "effective_date"] });
  });

  it("CSV export puts each field's value and quote in their own columns", () => {
    const csv = extractionResultsToCsv([{ file: "a.md", result: { status: "ok", data: { total_amount: good.total_amount, parties: good.parties }, attempts: 1, traceId: "t" } }]);
    const [head, row] = csv.trim().split("\r\n");
    expect(head).toBe("file,status,issues,total_amount,total_amount.evidence,parties,parties.evidence");
    expect(row).toContain("5800");
    expect(row).toContain("Brightfield Studio; Northwind Bakery Ltd.");
  });
});

// ------------------------------------------------------------------ admin API

const USER = "user-key-0123456789abcdefghij";
const ADMIN = "admin-key-0123456789abcdefghij";
let server: Server;
let base: string;

/** Fake eval runner: prints two lines, writes a results file like evals/run.ts, exits when told to. */
function fakeSpawner(resultsDir: string) {
  let finish!: (code: number) => void;
  const spawner: Spawner = (args) => {
    const lines: ((l: string) => void)[] = [];
    const done = new Promise<number>((res) => {
      finish = async (code) => {
        lines.forEach((cb) => cb("PASS  qa-1"));
        await mkdir(resultsDir, { recursive: true });
        const mode = args.includes("--retrieval-only") ? "retrieval-only" : "full";
        await writeFile(
          join(resultsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${mode}.json`),
          JSON.stringify({ summary: { mode, cases: 2, passRate: 0.5, secret: "dropped" }, results: [], comparison: { broken: ["qa-2"], fixed: [] } }),
        );
        res(code);
      };
    });
    return { onLine: (cb) => lines.push(cb), done };
  };
  return { spawner, finish: (code = 0) => finish(code) };
}

async function startApi(evals?: EvalJobs) {
  const app = appConfig();
  const service = createService(app, { llm: new FakeLlm([]), sink: new MemoryTraceSink() });
  await service.sync();
  const serverConfig = loadServerConfig(app, { API_KEYS: `anna:${USER}`, ADMIN_API_KEYS: `ops:${ADMIN}`, EVALS_DIR: join(dir, "evals") });
  server = createServer(createApiHandler({ service, app, server: serverConfig, checkLlm: async () => true, log: () => {}, evals }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const call = (path: string, key: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: `Bearer ${key}`, ...(init.headers as Record<string, string>) } });
const json = (path: string, body: unknown, key = ADMIN) =>
  call(path, key, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("admin API", () => {
  afterEach(async () => {
    await new Promise((r) => server?.close(r));
  });

  it("document routes need an admin key", async () => {
    await startApi();
    expect((await call("/admin/documents?filename=a.md", USER, { method: "POST", body: "# A\n\ntext" })).status).toBe(403);
    expect((await json("/admin/documents/archive", { source: "parking.md" }, USER)).status).toBe(403);
    expect((await call("/admin/audit", USER)).status).toBe(403);
    expect((await call("/admin/evals", USER)).status).toBe(403);
    expect(await (await call("/health", USER)).json()).toMatchObject({ role: "user" });
    expect(await (await call("/health", ADMIN)).json()).toMatchObject({ role: "admin" });
  });

  it("upload, archive, restore and delete over HTTP, each recorded in the audit log", async () => {
    await startApi();
    const up = await call("/admin/documents?filename=handbook/remote.md", ADMIN, { method: "POST", body: "# Remote\n\nWork remotely up to 3 days a week." });
    expect(up.status).toBe(200);
    expect(await up.json()).toMatchObject({ source: "handbook/remote.md", replaced: false, indexed: true });
    expect((await json("/admin/documents/archive", { source: "parking.md" })).status).toBe(200);
    let docs = (await (await call("/documents", USER)).json()) as { files: { source: string; version: number }[]; archived: { source: string }[] };
    expect(docs.files.map((f) => f.source)).toEqual(["handbook/remote.md", "vacation.md"]);
    expect(docs.archived.map((a) => a.source)).toEqual(["parking.md"]);
    expect((await json("/admin/documents/restore", { source: "parking.md" })).status).toBe(200);
    expect((await call("/admin/documents?source=handbook/remote.md", ADMIN, { method: "DELETE" })).status).toBe(200);
    docs = (await (await call("/documents", USER)).json()) as typeof docs;
    expect(docs.files.map((f) => f.source)).toEqual(["parking.md", "vacation.md"]);

    expect((await call("/admin/documents?filename=../escape.md", ADMIN, { method: "POST", body: "x" })).status).toBe(400);
    expect((await call("/admin/documents?source=nope.md", ADMIN, { method: "DELETE" })).status).toBe(404);
    expect((await json("/admin/documents/restore", { source: "vacation.md" })).status).toBe(404);

    const audit = (await (await call("/admin/audit?type=document", ADMIN)).json()) as {
      records: { action: string; source: string; status: string; userId: string }[];
    };
    // Newest first; refused attempts are recorded too.
    expect(audit.records.map((r) => `${r.action} ${r.source} ${r.status}`)).toEqual([
      "restore vacation.md error",
      "delete nope.md error",
      "add ../escape.md error",
      "delete handbook/remote.md ok",
      "restore parking.md ok",
      "archive parking.md ok",
      "add handbook/remote.md ok",
    ]);
    expect(audit.records.every((r) => r.userId === "ops")).toBe(true);
    expect((await call("/admin/audit?since=yesterday", ADMIN)).status).toBe(400);
  });

  it("custom fields over HTTP: kinds are listed, bad fields are a 400, a good request returns the field report", async () => {
    await startApi();
    const kinds = (await (await call("/extract/kinds", USER)).json()) as { kinds: { kind: string }[] };
    expect(kinds.kinds.map((k) => k.kind)).toEqual(["policy", "contract", "invoice", "custom"]);
    expect((await json("/extract", { kind: "custom", text: "x", fields: [{ name: "Bad", type: "string" }] }, USER)).status).toBe(400);
    expect((await json("/extract", { kind: "custom", text: "x" }, USER)).status).toBe(400);
  });

  it("runs a test set as a background job, one at a time, and reports the runner's own summary", async () => {
    await mkdir(join(dir, "evals", "clients", "acme"), { recursive: true });
    await writeFile(join(dir, "evals", "clients", "acme", "dataset.jsonl"), '{"id":"qa-1"}\n{"id":"qa-2"}\n');
    const fake = fakeSpawner(join(dir, "evals", "clients", "acme", "results"));
    await startApi(new EvalJobs({ evalsDir: join(dir, "evals"), indexDir: join(dir, "eval-index") }, fake.spawner));

    const list = (await (await call("/admin/evals", ADMIN)).json()) as { datasets: { id: string; cases: number }[] };
    expect(list.datasets).toEqual([{ id: "clients/acme/dataset.jsonl", cases: 2 }]);
    expect((await json("/admin/evals", { dataset: "../../etc/passwd" })).status).toBe(404);

    const started = await json("/admin/evals", { dataset: "clients/acme/dataset.jsonl", mode: "retrieval-only" });
    expect(started.status).toBe(202);
    const job = (await started.json()) as { id: string; status: string };
    expect(job.status).toBe("running");
    expect((await json("/admin/evals", { dataset: "clients/acme/dataset.jsonl", mode: "full" })).status).toBe(409);

    await new Promise((r) => setTimeout(r, 5)); // results file name must sort after the start time
    fake.finish(0);
    let done: { status: string; summary: Record<string, unknown>; comparison: { broken: string[] }; output: string[] } | undefined;
    for (let i = 0; i < 50 && done?.status !== "passed"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      done = (await (await call(`/admin/evals/${job.id}`, ADMIN)).json()) as typeof done;
    }
    expect(done).toMatchObject({ status: "passed", summary: { mode: "retrieval-only", cases: 2, passRate: 0.5 }, comparison: { broken: ["qa-2"] } });
    expect(done!.summary).not.toHaveProperty("secret");
    expect(done!.output).toContain("PASS  qa-1");
    const history = (await (await call("/admin/evals", ADMIN)).json()) as { history: Record<string, { regressions: number }[]> };
    expect(history.history["clients/acme/dataset.jsonl"]![0]).toMatchObject({ regressions: 1 });
  });
});

describe("index without version fields", () => {
  it("an index written before versioning still loads and is upgraded by the next sync", async () => {
    const svc = makeService();
    await svc.sync();
    const raw = JSON.parse(await readFile(join(dir, "index.json"), "utf8")) as { files: Record<string, unknown>[] };
    for (const f of raw.files) {
      delete f["docId"];
      delete f["version"];
      delete f["history"];
    }
    await writeFile(join(dir, "index.json"), JSON.stringify(raw));
    expect((await JsonVectorStore.loadUnchecked(join(dir, "index.json")))!.files![0]!.version).toBeUndefined();
    const fresh = makeService();
    await fresh.sync();
    expect((await fresh.documents()).files!.map((f) => f.version)).toEqual([1, 1]);
  });
});
