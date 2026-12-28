/**
 * Audit log: who asked what, what the system answered, from which sources and which version of the
 * index. Separate from traces (timings, tokens, outcomes), with its own content setting and retention,
 * because it holds what people asked and what the documents said.
 *
 * One JSON line per question, extraction, change to a saved record, document change or register decision, in a file per UTC day: logs/audit/2026-12-11.jsonl.
 */
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig } from "../config";
import type { ExtractionResult } from "../extraction/extract";
import { appendPrivate, writePrivate } from "../privateFiles";
import type { QaResult } from "../qa/schema";

const DAILY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

export type AuditMode = AppConfig["audit"]["mode"];

/** Who and against what. `userId` is the API key label, or "cli" for command-line use. */
export interface AuditContext {
  userId: string;
}

interface Common {
  at: string;
  traceId: string;
  userId: string;
  /** "full" or "hashed": tells a reader whether text fields hold text or keyed hashes. */
  content: Exclude<AuditMode, "off">;
  latencyMs: number;
  /** The text in this record was taken out later, because the document it came from was deleted for good. */
  textRemoved?: "document deleted";
}

export interface QaAuditRecord extends Common {
  type: "qa";
  /** When the index used for this answer was built: ties an answer to the document set it came from. */
  indexVersion: string | null;
  embedder: string;
  model: string;
  question: string;
  status: QaResult["status"];
  decidedBy: "retrieval" | "model" | "verification" | null;
  answer: string | null;
  citations: { chunkId: string; source: string; section: string | null; quote: string }[];
  rejectedCitations: { chunkId: string; quote: string; problem: string }[];
  /** Numbers or negative claims in the answer that no kept quote contains. Optional: older records lack it. */
  unsupportedClaims?: { sentence: string; reason: string; detail: string }[];
  clarifyingQuestion: string | null;
  declineReason: string | null;
  retrieved: { chunkId: string; score: number }[];
  /** Trace id of the earlier answer this one repeats. Absent when the model was asked. */
  reusedFrom?: string;
  error: { code: string; message: string } | null;
}

export interface ExtractionAuditRecord extends Common {
  type: "extract";
  kind: string;
  model: string;
  /** Uploaded or local file; null for raw text input. */
  file: { name: string; sha256: string; bytes: number } | null;
  input: { sha256: string; chars: number } | null;
  status: ExtractionResult<unknown>["status"];
  attempts: number;
  issues: string[];
  /** The extracted record (full) or a hash of its JSON (hashed). */
  record: unknown;
  error: { code: string; message: string } | null;
}

/** A change to what the assistant answers from. Paths and hashes only, never document content. */
export interface DocumentAuditRecord extends Common {
  type: "document";
  action: "add" | "replace" | "archive" | "restore" | "delete";
  source: string;
  file: { sha256: string; bytes: number } | null;
  /** Index after the change took effect, or null if the sync failed (see error). */
  indexVersion: string | null;
  status: "ok" | "error";
  error: { code: string; message: string } | null;
}

/** A person's decision on a line of the obligations register. */
export interface RegisterAuditRecord extends Common {
  type: "register";
  action: "confirm" | "remove" | "undo";
  source: string;
  requirement: string;
  /** Absent in older records. */
  who?: string | null;
  deadline: string | null;
  quote: string;
  status: "ok";
  error: null;
}

/** A person's change to a record they extracted, or its deletion. */
export interface RecordAuditRecord extends Common {
  type: "record";
  action: "confirm" | "correct" | "undo" | "delete";
  recordId: string;
  /** The extraction it came from, as in its own audit record. */
  extractionTraceId: string;
  kind: string;
  file: string;
  /** Null for a deletion. */
  field: string | null;
  from: string | null;
  to: string | null;
  /** Why it was deleted, when its owner didn't do it: the document it was read from was deleted for good. */
  reason?: "document deleted";
  status: "ok";
  error: null;
}

export type AuditRecord = RecordAuditRecord | QaAuditRecord | ExtractionAuditRecord | DocumentAuditRecord | RegisterAuditRecord;

export interface AuditQuery {
  /** YYYY-MM-DD, inclusive. Default: today. */
  since?: string;
  until?: string;
  type?: AuditRecord["type"];
  status?: string;
  userId?: string;
  /** Newest records first, at most this many. */
  limit?: number;
}

/** Read records from the daily files, filtered. Shared by `npm run audit` and the admin API. */
export async function readAuditRecords(dir: string, q: AuditQuery = {}): Promise<AuditRecord[]> {
  const today = new Date().toISOString().slice(0, 10);
  const since = q.since ?? today;
  const until = q.until ?? today;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const files = names.filter((n) => DAILY_FILE.test(n) && n.slice(0, 10) >= since && n.slice(0, 10) <= until).sort();
  const out: AuditRecord[] = [];
  for (const f of files) {
    for (const line of (await readFile(join(dir, f), "utf8")).split("\n")) {
      if (!line.trim()) continue;
      let r: AuditRecord;
      try {
        r = JSON.parse(line) as AuditRecord;
      } catch {
        continue; // a line cut off by a crash mid-write: skip it rather than fail the whole review
      }
      if (q.type && r.type !== q.type) continue;
      if (q.status && r.status !== q.status) continue;
      if (q.userId && r.userId !== q.userId) continue;
      out.push(r);
    }
  }
  return q.limit === undefined ? out : out.slice(-q.limit).reverse();
}

export interface AuditSink {
  write(record: AuditRecord): Promise<void>;
  /** Replace every stored record for which `change` returns another one. */
  rewrite(change: (record: AuditRecord) => AuditRecord): Promise<void>;
}

const chunkSource = (chunkId: string) => chunkId.replace(/#\d+$/, "");

/**
 * The record without what it says of the documents in `sources` and the saved records in `recordIds`: who, when,
 * which document and how it ended stay. An answer goes as a whole, since any part of it can rest on the document;
 * the question is the person's own words and stays. Hashes hold no text and stay.
 */
export function withoutDocumentText(r: AuditRecord, sources: ReadonlySet<string>, recordIds: ReadonlySet<string>): AuditRecord {
  if (r.content === "hashed" || r.textRemoved) return r;
  const removed = { textRemoved: "document deleted" as const };
  switch (r.type) {
    case "qa": {
      const from = (list: { chunkId: string }[]) => list.some((c) => sources.has(chunkSource(c.chunkId)));
      // Most searches find passages of several documents. An answer rests on the ones it quotes; what the model says
      // without a quote (a part that isn't in the quotes, a reason to decline) can come from any passage found.
      const unquoted = r.status !== "answered" || (r.unsupportedClaims?.length ?? 0) > 0;
      if (!from([...r.citations, ...r.rejectedCitations]) && !(unquoted && from(r.retrieved))) return r;
      if (r.answer === null && r.clarifyingQuestion === null && r.declineReason === null) return r;
      const blank = <T extends { quote: string }>(list: T[]) => list.map((c) => ({ ...c, quote: "" }));
      return {
        ...r,
        ...removed,
        answer: null,
        citations: blank(r.citations),
        rejectedCitations: blank(r.rejectedCitations),
        ...(r.unsupportedClaims ? { unsupportedClaims: r.unsupportedClaims.map((u) => ({ ...u, sentence: "", detail: "" })) } : {}),
        clarifyingQuestion: null,
        declineReason: null,
      };
    }
    case "extract":
      return r.file && sources.has(r.file.name) ? { ...r, ...removed, issues: [], record: null } : r;
    case "register":
      return sources.has(r.source) ? { ...r, ...removed, requirement: "", who: null, deadline: null, quote: "" } : r;
    case "record":
      return recordIds.has(r.recordId) ? { ...r, ...removed, from: null, to: null } : r;
    case "document":
      return r;
  }
}

export class DailyJsonlAuditSink implements AuditSink {
  private working: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {}

  /** One file operation at a time, so a record written during a rewrite isn't lost. */
  private queue(work: () => Promise<void>): Promise<void> {
    const run = this.working.then(work);
    this.working = run.catch(() => undefined);
    return run;
  }

  write(record: AuditRecord): Promise<void> {
    return this.queue(() => appendPrivate(join(this.dir, `${record.at.slice(0, 10)}.jsonl`), `${JSON.stringify(record)}\n`));
  }

  rewrite(change: (record: AuditRecord) => AuditRecord): Promise<void> {
    return this.queue(async () => {
      const names = await readdir(this.dir).catch(() => [] as string[]);
      for (const name of names.filter((n) => DAILY_FILE.test(n)).sort()) {
        const path = join(this.dir, name);
        const before = (await readFile(path, "utf8")).split("\n").filter((l) => l.trim());
        const after = before.flatMap((line) => {
          let record: AuditRecord;
          try {
            record = JSON.parse(line) as AuditRecord;
          } catch {
            return []; // cut off by a crash: nobody can read it as a record, but it may still hold text
          }
          const changed = change(record);
          return changed === record ? line : JSON.stringify(changed);
        });
        if (after.join("\n") !== before.join("\n")) await writePrivate(path, after.map((l) => `${l}\n`).join(""));
      }
    });
  }
}

export class MemoryAuditSink implements AuditSink {
  readonly records: AuditRecord[] = [];
  async write(record: AuditRecord): Promise<void> {
    this.records.push(record);
  }
  async rewrite(change: (record: AuditRecord) => AuditRecord): Promise<void> {
    this.records.splice(0, this.records.length, ...this.records.map(change));
  }
}

/** Delete daily files older than `days` (by file name). Returns the files removed. */
export async function pruneAuditLogs(dir: string, days: number, now = new Date()): Promise<string[]> {
  if (days <= 0) return [];
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const old = names.filter((n) => DAILY_FILE.test(n) && n.slice(0, 10) < cutoff);
  await Promise.all(old.map((n) => rm(join(dir, n))));
  return old;
}

/**
 * Builds and writes audit records under the configured content mode. A failed write is counted and
 * reported (and visible in /health), but does not fail the user's request.
 */
export class AuditLog {
  writeErrors = 0;

  constructor(
    private readonly cfg: AppConfig["audit"],
    private readonly sink: AuditSink,
  ) {}

  get mode(): AuditMode {
    return this.cfg.mode;
  }

  /** Text as stored: itself (full) or an HMAC-SHA256 under the configured secret (hashed). */
  private text(value: string): string;
  private text(value: string | null): string | null;
  private text(value: string | null): string | null {
    if (value === null || this.cfg.mode !== "hashed") return value;
    return `hmac:${createHmac("sha256", this.cfg.hashSecret!).update(value).digest("hex")}`;
  }

  /** Documents deleted for good: take out what earlier records quote from them. Fails loudly, unlike a write. */
  async forgetDocuments(sources: string[], recordIds: string[]): Promise<void> {
    const [s, r] = [new Set(sources), new Set(recordIds)];
    await this.sink.rewrite((record) => withoutDocumentText(record, s, r));
  }

  async qa(
    ctx: AuditContext,
    result: QaResult,
    meta: { indexVersion: string | null; embedder: string; model: string; latencyMs: number },
  ): Promise<void> {
    if (this.cfg.mode === "off") return;
    const record: QaAuditRecord = {
      type: "qa",
      at: new Date().toISOString(),
      traceId: result.traceId,
      userId: ctx.userId,
      content: this.cfg.mode,
      latencyMs: meta.latencyMs,
      indexVersion: meta.indexVersion,
      embedder: meta.embedder,
      model: meta.model,
      question: this.text(result.question),
      status: result.status,
      decidedBy: result.status === "insufficient_context" ? result.decidedBy : null,
      answer: result.status === "answered" ? this.text(result.answer) : null,
      citations:
        result.status === "answered"
          ? result.citations.map((c) => ({ chunkId: c.chunkId, source: c.source, section: c.section, quote: this.text(c.quote) }))
          : [],
      rejectedCitations:
        result.status === "answered"
          ? result.citationIssues.map((c) => ({ chunkId: c.chunkId, quote: this.text(c.quote), problem: c.problem }))
          : [],
      unsupportedClaims:
        result.status === "answered"
          ? result.unsupportedClaims.map((u) => ({ sentence: this.text(u.sentence), reason: u.reason, detail: this.text(u.detail) }))
          : [],
      clarifyingQuestion: result.status === "needs_clarification" ? this.text(result.clarifyingQuestion) : null,
      declineReason: result.status === "insufficient_context" ? this.text(result.reason) : null,
      retrieved: result.retrieved,
      ...(result.reused ? { reusedFrom: result.reused.traceId } : {}),
      error: result.status === "error" ? { code: result.code, message: result.message } : null,
    };
    await this.write(record);
  }

  async extraction(
    ctx: AuditContext,
    result: ExtractionResult<unknown>,
    meta: {
      kind: string;
      model: string;
      latencyMs: number;
      file?: { name: string; bytes: Buffer };
      text?: string;
    },
  ): Promise<void> {
    if (this.cfg.mode === "off") return;
    const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
    const record: ExtractionAuditRecord = {
      type: "extract",
      at: new Date().toISOString(),
      traceId: result.traceId,
      userId: ctx.userId,
      content: this.cfg.mode,
      latencyMs: meta.latencyMs,
      kind: meta.kind,
      model: meta.model,
      // File names and content hashes are kept in both modes: they identify *which* document, not what it says.
      file: meta.file ? { name: meta.file.name, sha256: sha256(meta.file.bytes), bytes: meta.file.bytes.length } : null,
      input: meta.text !== undefined ? { sha256: sha256(meta.text), chars: meta.text.length } : null,
      status: result.status,
      attempts: result.attempts,
      // Issues can quote document text (e.g. an evidence quote that wasn't found), so they follow the content mode.
      issues:
        result.status === "invalid"
          ? result.issues.map((i) => this.text(i))
          : result.status === "incomplete"
            ? result.missing.map((m) => `missing required field: ${m}`)
            : [],
      record: result.status === "error" ? null : this.cfg.mode === "hashed" ? this.text(JSON.stringify(result.data)) : result.data,
      error: result.status === "error" ? { code: result.code, message: result.message } : null,
    };
    await this.write(record);
  }

  async document(
    ctx: AuditContext,
    change: {
      action: DocumentAuditRecord["action"];
      source: string;
      bytes?: Buffer;
      indexVersion: string | null;
      error?: { code: string; message: string };
      latencyMs: number;
    },
  ): Promise<void> {
    if (this.cfg.mode === "off") return;
    await this.write({
      type: "document",
      at: new Date().toISOString(),
      traceId: `doc-${randomUUID()}`,
      userId: ctx.userId,
      content: this.cfg.mode,
      latencyMs: change.latencyMs,
      action: change.action,
      source: change.source,
      file: change.bytes ? { sha256: createHash("sha256").update(change.bytes).digest("hex"), bytes: change.bytes.length } : null,
      indexVersion: change.indexVersion,
      status: change.error ? "error" : "ok",
      error: change.error ?? null,
    });
  }

  async register(ctx: AuditContext, action: RegisterAuditRecord["action"], line: { source: string; requirement: string; who?: string | null; deadline: string | null; quote: string }): Promise<void> {
    if (this.cfg.mode === "off") return;
    await this.write({
      type: "register",
      at: new Date().toISOString(),
      traceId: `reg-${randomUUID()}`,
      userId: ctx.userId,
      content: this.cfg.mode,
      latencyMs: 0,
      action,
      source: line.source,
      requirement: this.text(line.requirement),
      who: this.text(line.who ?? null),
      deadline: this.text(line.deadline),
      quote: this.text(line.quote),
      status: "ok",
      error: null,
    });
  }

  async record(
    ctx: AuditContext,
    action: RecordAuditRecord["action"],
    record: { id: string; kind: string; file: string; original: { traceId: string } },
    value?: { field: string; from: unknown; to: unknown },
    reason?: RecordAuditRecord["reason"],
  ): Promise<void> {
    if (this.cfg.mode === "off") return;
    const words = (v: unknown) => this.text(v === null || v === undefined ? null : Array.isArray(v) ? v.join("; ") : String(v));
    await this.write({
      type: "record",
      at: new Date().toISOString(),
      traceId: `rec-${randomUUID()}`,
      userId: ctx.userId,
      content: this.cfg.mode,
      latencyMs: 0,
      action,
      recordId: record.id,
      extractionTraceId: record.original.traceId,
      kind: record.kind,
      file: record.file,
      field: value?.field ?? null,
      from: words(value?.from),
      to: words(value?.to),
      ...(reason ? { reason } : {}),
      status: "ok",
      error: null,
    });
  }

  private async write(record: AuditRecord): Promise<void> {
    try {
      await this.sink.write(record);
    } catch (err) {
      this.writeErrors += 1;
      console.error(JSON.stringify({ level: "error", msg: "audit write failed", traceId: record.traceId, error: String(err) }));
    }
  }
}
