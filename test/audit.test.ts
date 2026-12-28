import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import {
  type ExtractionAuditRecord,
  AuditLog,
  MemoryAuditSink,
  pruneAuditLogs,
  type QaAuditRecord,
} from "../src/observability/audit";
import { MemoryTraceSink } from "../src/observability/trace";
import { createService } from "../src/service";
import { FakeLlm } from "./helpers";

const SECRET = "s".repeat(32);
const ANSWER = {
  interpretations: ["vacation days"],
  status: "answered",
  answer: "22 days.",
  citations: [
    { chunk_id: "vacation.md#0", quote: "22 days of paid vacation" },
    { chunk_id: "vacation.md#0", quote: "40 days of vacation" },
  ],
  clarifying_question: null,
  missing_information: null,
};
const POLICY_TEXT = "# Clean Desk Policy\n\nOwner: Workplace team. Lock your screen. Questions: desk@example.com";
const POLICY = {
  title: "Clean Desk Policy",
  owner_team: "Workplace team",
  effective_date: null,
  applies_to: [],
  obligations: [{ requirement: "Lock your screen", deadline: null, evidence: "Lock your screen.", who: null }],
  contact_email: "desk@example.com",
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "audit-test-"));
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "docs", "vacation.md"), "# Vacation\n\nEmployees get 22 days of paid vacation per year.");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function service(outputs: unknown[], env: Record<string, string> = {}) {
  const config = loadConfig({
    LLM_PROVIDER: "ollama",
    OLLAMA_MODEL: "m",
    EMBEDDING_PROVIDER: "local",
    DOCS_DIR: join(dir, "docs"),
    INDEX_PATH: join(dir, "index.json"),
    TRACE_LOG_PATH: join(dir, "traces.jsonl"),
    INGEST_REPORT_DIR: join(dir, "reports"),
    AUDIT_LOG_DIR: join(dir, "audit"),
    ...env,
  });
  const audit = new MemoryAuditSink();
  const svc = createService(config, { llm: new FakeLlm(outputs), sink: new MemoryTraceSink(), audit });
  await svc.sync();
  return { svc, audit };
}

describe("audit log: questions", () => {
  it("records who asked, the answer, kept and rejected quotes, and the index version", async () => {
    const { svc, audit } = await service([ANSWER]);
    const result = await svc.ask("How many vacation days?", { userId: "anna" });
    const r = audit.records[0] as QaAuditRecord;
    expect(r).toMatchObject({
      type: "qa",
      userId: "anna",
      content: "full",
      traceId: result.traceId,
      question: "How many vacation days?",
      status: "answered",
      answer: "22 days.",
      model: "ollama:m",
      embedder: "local-hash-v1-1024",
      citations: [{ chunkId: "vacation.md#0", source: "vacation.md", quote: "22 days of paid vacation" }],
      rejectedCitations: [{ chunkId: "vacation.md#0", quote: "40 days of vacation", problem: "quote_not_found" }],
      error: null,
    });
    expect(r.indexVersion).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(r.retrieved[0]).toMatchObject({ chunkId: "vacation.md#0" });
  });

  it("records declines with the gate that decided, and defaults the caller to cli", async () => {
    const { svc, audit } = await service([]);
    await svc.ask("zzz qqq xxx");
    expect(audit.records[0]).toMatchObject({ userId: "cli", status: "insufficient_context", decidedBy: "retrieval", answer: null });
    expect((audit.records[0] as QaAuditRecord).declineReason).toMatch(/No sufficiently relevant passages/);
  });

  it("records setup errors, with no index version", async () => {
    const audit = new MemoryAuditSink();
    const noIndex = createService(
      loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local", INDEX_PATH: join(dir, "none.json") }),
      { llm: new FakeLlm([]), sink: new MemoryTraceSink(), audit },
    );
    expect((await noIndex.ask("anything")).status).toBe("error");
    expect(audit.records[0]).toMatchObject({ status: "error", indexVersion: null, error: { code: "INDEX_MISSING" } });
  });

  it("hashed mode stores keyed hashes instead of text, consistently", async () => {
    const { svc, audit } = await service([ANSWER, ANSWER], { AUDIT_LOG_CONTENT: "hashed", AUDIT_HASH_SECRET: SECRET });
    await svc.ask("How many vacation days?", { userId: "anna" });
    await svc.ask("How many vacation days?", { userId: "ben" });
    const [a, b] = audit.records as QaAuditRecord[];
    expect(a!.content).toBe("hashed");
    expect(a!.question).toMatch(/^hmac:[0-9a-f]{64}$/);
    expect(a!.answer).toMatch(/^hmac:/);
    expect(a!.citations[0]!.quote).toMatch(/^hmac:/);
    expect(a!.citations[0]!.source).toBe("vacation.md"); // which document is kept; what it says is not
    expect(a!.question).toBe(b!.question); // same question → same hash, so repeats can still be counted
    expect(JSON.stringify(audit.records)).not.toMatch(/vacation days\?|22 days/);
  });

  it("hashed mode requires a long secret; off writes nothing", async () => {
    expect(() => loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local", AUDIT_LOG_CONTENT: "hashed" })).toThrow(
      /AUDIT_HASH_SECRET/,
    );
    const { svc, audit } = await service([ANSWER], { AUDIT_LOG_CONTENT: "off" });
    await svc.ask("How many vacation days?");
    expect(audit.records).toHaveLength(0);
  });

  it("a failed audit write is counted but doesn't fail the request", async () => {
    const config = loadConfig({
      LLM_PROVIDER: "ollama",
      OLLAMA_MODEL: "m",
      EMBEDDING_PROVIDER: "local",
      DOCS_DIR: join(dir, "docs"),
      INDEX_PATH: join(dir, "index.json"),
      INGEST_REPORT_DIR: join(dir, "reports"),
    });
    const svc = createService(config, {
      llm: new FakeLlm([ANSWER]),
      sink: new MemoryTraceSink(),
      audit: { write: async () => Promise.reject(new Error("disk full")), rewrite: async () => {} },
    });
    await svc.sync();
    const res = await svc.ask("How many vacation days?");
    expect(res.status).toBe("answered");
    expect(svc.audit.writeErrors).toBe(1);
  });
});

describe("audit log: extractions", () => {
  it("records the file name, size and hash with the record", async () => {
    const { svc, audit } = await service([POLICY]);
    await svc.extractBytes("policy", Buffer.from(POLICY_TEXT), "clean-desk.md", { userId: "ops" });
    const r = audit.records[0] as ExtractionAuditRecord;
    expect(r).toMatchObject({ type: "extract", userId: "ops", kind: "policy", status: "ok", attempts: 1, record: POLICY, input: null });
    expect(r.file).toMatchObject({ name: "clean-desk.md", bytes: POLICY_TEXT.length });
    expect(r.file!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records raw text input by hash and length, and unreadable files as errors", async () => {
    const { svc, audit } = await service([POLICY]);
    await svc.extract("policy", POLICY_TEXT);
    await svc.extractBytes("policy", Buffer.from("x"), "virus.exe");
    await svc.extractFile("policy", join(dir, "missing.pdf"));
    const [text, exe, missing] = audit.records as ExtractionAuditRecord[];
    expect(text!.input).toMatchObject({ chars: POLICY_TEXT.length });
    expect(exe).toMatchObject({ status: "error", error: { code: "INPUT" }, file: { name: "virus.exe" } });
    expect(missing).toMatchObject({ status: "error", file: { name: "missing.pdf", bytes: 0 } });
  });
});

describe("audit log: changes to saved records", () => {
  it("keeps the old and new value out of a hashed log", async () => {
    const audit = new MemoryAuditSink();
    const log = new AuditLog({ mode: "hashed", dir: "", hashSecret: "s".repeat(32), retentionDays: 0 }, audit);
    const record = { id: "r", kind: "invoice", file: "a.pdf", original: { traceId: "t" } };
    await log.record({ userId: "anna" }, "correct", record, { field: "issuer", from: "Acme Ltd.", to: ["Halden"] });
    await log.record({ userId: "anna" }, "correct", record, { field: "issuer", from: null, to: 5 });
    expect(JSON.stringify(audit.records)).not.toMatch(/Acme|Halden/);
    expect(audit.records[0]).toMatchObject({ content: "hashed", field: "issuer", from: expect.stringMatching(/^hmac:/), to: expect.stringMatching(/^hmac:/) });
    expect(audit.records[1]).toMatchObject({ from: null });
  });
});

describe("files and retention", () => {
  it("writes one file per day with owner-only permissions, and prunes old days", async () => {
    await service([]); // builds the index
    // The default sink (no override) writes daily files.
    const real = createService(
      loadConfig({
        LLM_PROVIDER: "ollama",
        OLLAMA_MODEL: "m",
        EMBEDDING_PROVIDER: "local",
        INDEX_PATH: join(dir, "index.json"),
        AUDIT_LOG_DIR: join(dir, "audit"),
      }),
      { llm: new FakeLlm([ANSWER]), sink: new MemoryTraceSink() },
    );
    await real.ask("How many vacation days?", { userId: "anna" });
    const files = await readdir(join(dir, "audit"));
    expect(files).toEqual([`${new Date().toISOString().slice(0, 10)}.jsonl`]);
    const { mode } = await import("node:fs").then((fs) => fs.statSync(join(dir, "audit", files[0]!)));
    expect(mode & 0o777).toBe(0o600);
    expect(JSON.parse((await readFile(join(dir, "audit", files[0]!), "utf8")).trim())).toMatchObject({ userId: "anna" });

    await writeFile(join(dir, "audit", "2020-01-01.jsonl"), "{}\n");
    expect(await pruneAuditLogs(join(dir, "audit"), 30)).toEqual(["2020-01-01.jsonl"]);
    expect(await pruneAuditLogs(join(dir, "audit"), 0)).toEqual([]);
    expect(await readdir(join(dir, "audit"))).toEqual(files);
  });
});
