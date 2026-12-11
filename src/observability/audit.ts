/**
 * Audit log: who asked what, what the system answered, from which sources and which version of the
 * index. Separate from traces (timings, tokens, outcomes), with its own content setting and retention,
 * because it holds what people asked and what the documents said.
 *
 * One JSON line per question or extraction, in a file per UTC day: logs/audit/2026-12-11.jsonl.
 */
import { createHash, createHmac } from "node:crypto";
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig } from "../config";
import type { ExtractionResult } from "../extraction/extract";
import type { QaResult } from "../qa/schema";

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
  clarifyingQuestion: string | null;
  declineReason: string | null;
  retrieved: { chunkId: string; score: number }[];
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

export type AuditRecord = QaAuditRecord | ExtractionAuditRecord;

export interface AuditSink {
  write(record: AuditRecord): Promise<void>;
}

export class DailyJsonlAuditSink implements AuditSink {
  constructor(private readonly dir: string) {}
  async write(record: AuditRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(join(this.dir, `${record.at.slice(0, 10)}.jsonl`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }
}

export class MemoryAuditSink implements AuditSink {
  readonly records: AuditRecord[] = [];
  async write(record: AuditRecord): Promise<void> {
    this.records.push(record);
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
  const old = names.filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n.slice(0, 10) < cutoff);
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
      clarifyingQuestion: result.status === "needs_clarification" ? this.text(result.clarifyingQuestion) : null,
      declineReason: result.status === "insufficient_context" ? this.text(result.reason) : null,
      retrieved: result.retrieved,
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
      issues: result.status === "invalid" ? result.issues.map((i) => this.text(i)) : [],
      record: result.status === "error" ? null : this.cfg.mode === "hashed" ? this.text(JSON.stringify(result.data)) : result.data,
      error: result.status === "error" ? { code: result.code, message: result.message } : null,
    };
    await this.write(record);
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
