import { dirname, join } from "node:path";
import { z } from "zod";
import { AppError } from "./errors";
import type { RedactOptions } from "./ingest/redact";
import { LOCAL, type WorkspaceRef } from "./tenancy/context";

const optionalNumber = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : Number(v)))
  .pipe(z.number().nonnegative().optional());

const intWithDefault = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? def : Number(v)))
    .pipe(z.number().int().positive());

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : v.trim()));

const EnvSchema = z.object({
  LLM_PROVIDER: z.enum(["anthropic", "ollama"]).default("anthropic"),
  OLLAMA_HOST: z.string().default("http://localhost:11434"),
  OLLAMA_MODEL: optionalString,
  OLLAMA_NUM_CTX: intWithDefault(8192),
  OLLAMA_TIMEOUT_MS: intWithDefault(600_000),
  ANTHROPIC_MODEL: optionalString,
  ANTHROPIC_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  ANTHROPIC_FALLBACKS: z.enum(["default", "off"]).default("default"),
  ANTHROPIC_MAX_TOKENS: intWithDefault(16000),
  ANTHROPIC_TIMEOUT_MS: intWithDefault(120_000),
  ANTHROPIC_MAX_RETRIES: intWithDefault(2),
  ANTHROPIC_SPEND_LIMIT_USD: optionalNumber,

  EMBEDDING_PROVIDER: z.enum(["voyage", "ollama", "local"]).default("voyage"),
  OLLAMA_EMBED_MODEL: optionalString,
  /** Task prefixes some embedding models expect. Not trimmed: a trailing space is usually part of the prefix. */
  OLLAMA_EMBED_QUERY_PREFIX: z.string().optional(),
  OLLAMA_EMBED_DOCUMENT_PREFIX: z.string().optional(),
  VOYAGE_API_KEY: optionalString,
  VOYAGE_MODEL: optionalString,

  DOCS_DIR: z.string().default("data/docs"),
  INGEST_SANITIZE: z.enum(["true", "false"]).default("true"),
  /** Take private keys, access keys and passwords out of a text before it is indexed or read by a model. */
  REDACT_SECRETS: z.enum(["true", "false"]).default("true"),
  /** The same for email addresses, phone numbers, bank accounts and payment cards. */
  REDACT_PERSONAL_DATA: z.enum(["true", "false"]).default("false"),
  /** Malware scan of every file before it is opened. */
  FILE_SCANNER: z.enum(["none", "clamav"]).default("none"),
  /** host:port or socket path of clamd. Files are sent to it as they are: the same machine or a private network only. */
  CLAMAV_ADDRESS: optionalString,
  INDEX_PATH: z.string().default("data/index/index.json"),
  /** The saved obligations register. Default: obligations.json beside the index. */
  REGISTER_PATH: optionalString,
  /** Folder for extracted records people save. Default: records/ beside the index. */
  RECORDS_DIR: optionalString,
  /** Delete saved records read more than this many days ago. 0 keeps them until their owner deletes them. */
  RECORDS_RETENTION_DAYS: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? 0 : Number(v)))
    .pipe(z.number().int().nonnegative()),
  CHUNK_MAX_CHARS: intWithDefault(1200),
  CHUNK_OVERLAP_CHARS: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? 150 : Number(v)))
    .pipe(z.number().int().nonnegative()),
  RETRIEVAL_TOP_K: intWithDefault(5),
  RETRIEVAL_MIN_SCORE: optionalNumber,

  /** Repeat an earlier checked answer when the same question comes in and the documents are unchanged. */
  ANSWER_REUSE: z.enum(["true", "false"]).default("true"),
  /** Set by `npm run demo`: answers the model wrote beforehand (src/qa/prepared.ts). */
  PREPARED_ANSWERS_PATH: optionalString,

  EXTRACTION_MAX_ATTEMPTS: intWithDefault(2),

  PRICE_INPUT_PER_MTOK: optionalNumber,
  PRICE_OUTPUT_PER_MTOK: optionalNumber,
  PRICE_CACHE_READ_PER_MTOK: optionalNumber,
  PRICE_CACHE_WRITE_PER_MTOK: optionalNumber,
  PRICE_EMBEDDING_PER_MTOK: optionalNumber,

  /** Encrypt everything stored, with keys that only this master key opens. A path, never the key itself. Unset: ordinary files. */
  MASTER_KEY_FILE: optionalString,

  TRACE_LOG_PATH: z.string().default("logs/traces.jsonl"),
  /** One JSON report per ingest/sync: what was added, updated, removed, failed, quarantined, duplicated. */
  INGEST_REPORT_DIR: z.string().default("logs/ingest"),
  /** full: question, answer and quotes stored. hashed: keyed hashes instead of text. off: no audit log. */
  AUDIT_LOG_CONTENT: z.enum(["full", "hashed", "off"]).default("full"),
  AUDIT_LOG_DIR: z.string().default("logs/audit"),
  REPORT_DIR: z.string().default("logs/reports"),
  /** Chat webhook (Slack, Teams, …) for the report summary. Gets counts and alerts only, never question text. */
  REPORT_WEBHOOK_URL: optionalString,
  REPORT_MAX_ERROR_RATE: z.coerce.number().min(0).max(1).default(0.05),
  REPORT_MAX_P95_MS: z.coerce.number().int().positive().default(120_000),
  REPORT_MAX_RETRIEVAL_DECLINE_RATE: z.coerce.number().min(0).max(1).default(0.3),
  AUDIT_HASH_SECRET: optionalString,
  /** Delete daily audit files older than this many days. 0 keeps everything. */
  AUDIT_RETENTION_DAYS: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? 0 : Number(v)))
    .pipe(z.number().int().nonnegative()),
});

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface Pricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number | undefined;
  cacheWritePerMTok: number | undefined;
  embeddingPerMTok: number | undefined;
}

export interface AppConfig {
  llm: {
    provider: "anthropic" | "ollama";
    model: string | undefined; // validated lazily: retrieval-only paths don't need it
    effort: Effort;
    fallbacks: boolean;
    maxTokens: number;
    timeoutMs: number;
    maxRetries: number;
    /** Hosted models only: send nothing more once this process has spent this much (estimated from PRICE_*). */
    spendLimitUsd?: number | undefined;
    ollama: { host: string; numCtx: number; timeoutMs: number };
  };
  embeddings:
    | { provider: "voyage"; apiKey: string; model: string }
    | {
        provider: "ollama";
        host: string;
        model: string;
        timeoutMs: number;
        queryPrefix: string | undefined;
        documentPrefix: string | undefined;
      }
    | { provider: "local" };
  docsDir: string;
  indexPath: string;
  registerPath: string;
  records: { dir: string; retentionDays: number };
  chunking: { maxChars: number; overlapChars: number };
  sanitizeOnIngest: boolean;
  redact: RedactOptions;
  scan: { scanner: "none" } | { scanner: "clamav"; address: string; timeoutMs: number };
  retrieval: { topK: number; minScore: number | undefined };
  answerReuse: boolean;
  preparedAnswersPath?: string | undefined;
  extraction: { maxAttempts: number };
  pricing: Pricing | undefined;
  /** `keysPath`: the data keys, wrapped by the master key. The ids say whose files these are, and are sealed into each. */
  encryption: { masterKeyFile: string | undefined; keysPath: string } & WorkspaceRef;
  traceLogPath: string;
  ingestReportDir: string;
  audit: { mode: "full" | "hashed" | "off"; dir: string; hashSecret: string | undefined; retentionDays: number };
  report: {
    dir: string;
    webhookUrl: string | undefined;
    thresholds: { maxErrorRate: number; maxP95Ms: number; maxRetrievalDeclineRate: number };
  };
}

/** Parse and validate configuration once, at the edge. Business logic receives typed config. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new AppError("CONFIG", `Invalid configuration: ${issues}`);
  }
  const e = parsed.data;

  let embeddings: AppConfig["embeddings"];
  if (e.EMBEDDING_PROVIDER === "voyage") {
    if (!e.VOYAGE_API_KEY || !e.VOYAGE_MODEL) {
      throw new AppError(
        "CONFIG",
        "EMBEDDING_PROVIDER=voyage requires VOYAGE_API_KEY and VOYAGE_MODEL (or set EMBEDDING_PROVIDER=local).",
      );
    }
    embeddings = { provider: "voyage", apiKey: e.VOYAGE_API_KEY, model: e.VOYAGE_MODEL };
  } else if (e.EMBEDDING_PROVIDER === "ollama") {
    if (!e.OLLAMA_EMBED_MODEL) {
      throw new AppError(
        "CONFIG",
        "EMBEDDING_PROVIDER=ollama requires OLLAMA_EMBED_MODEL (an embedding model you have pulled, e.g. `ollama pull bge-m3`).",
      );
    }
    embeddings = {
      provider: "ollama",
      host: e.OLLAMA_HOST.replace(/\/+$/, ""),
      model: e.OLLAMA_EMBED_MODEL,
      timeoutMs: e.OLLAMA_TIMEOUT_MS,
      queryPrefix: e.OLLAMA_EMBED_QUERY_PREFIX || undefined,
      documentPrefix: e.OLLAMA_EMBED_DOCUMENT_PREFIX || undefined,
    };
  } else {
    embeddings = { provider: "local" };
  }

  if (e.AUDIT_LOG_CONTENT === "hashed" && (e.AUDIT_HASH_SECRET ?? "").length < 32) {
    // Plain hashes of short questions can be reversed by guessing; a secret key prevents that.
    throw new AppError("CONFIG", "AUDIT_LOG_CONTENT=hashed requires AUDIT_HASH_SECRET of at least 32 characters (e.g. `openssl rand -hex 32`).");
  }

  if (e.REPORT_WEBHOOK_URL && !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(e.REPORT_WEBHOOK_URL)) {
    throw new AppError("CONFIG", "REPORT_WEBHOOK_URL must use https:// (plain http only to localhost).");
  }

  if (e.CHUNK_OVERLAP_CHARS >= e.CHUNK_MAX_CHARS) {
    throw new AppError("CONFIG", "CHUNK_OVERLAP_CHARS must be smaller than CHUNK_MAX_CHARS.");
  }

  // A local model costs nothing per token; only price hosted APIs.
  const pricing: Pricing | undefined =
    e.LLM_PROVIDER === "anthropic" &&
    e.PRICE_INPUT_PER_MTOK !== undefined && e.PRICE_OUTPUT_PER_MTOK !== undefined
      ? {
          inputPerMTok: e.PRICE_INPUT_PER_MTOK,
          outputPerMTok: e.PRICE_OUTPUT_PER_MTOK,
          cacheReadPerMTok: e.PRICE_CACHE_READ_PER_MTOK,
          cacheWritePerMTok: e.PRICE_CACHE_WRITE_PER_MTOK,
          embeddingPerMTok: e.PRICE_EMBEDDING_PER_MTOK,
        }
      : undefined;

  if (e.FILE_SCANNER === "clamav" && !e.CLAMAV_ADDRESS) {
    throw new AppError("CONFIG", "FILE_SCANNER=clamav requires CLAMAV_ADDRESS (host:port, or the path of clamd's socket).");
  }

  return {
    llm: {
      provider: e.LLM_PROVIDER,
      model: e.LLM_PROVIDER === "ollama" ? e.OLLAMA_MODEL : e.ANTHROPIC_MODEL,
      effort: e.ANTHROPIC_EFFORT,
      fallbacks: e.ANTHROPIC_FALLBACKS === "default",
      maxTokens: e.ANTHROPIC_MAX_TOKENS,
      timeoutMs: e.ANTHROPIC_TIMEOUT_MS,
      maxRetries: e.ANTHROPIC_MAX_RETRIES,
      spendLimitUsd: e.ANTHROPIC_SPEND_LIMIT_USD,
      ollama: { host: e.OLLAMA_HOST.replace(/\/+$/, ""), numCtx: e.OLLAMA_NUM_CTX, timeoutMs: e.OLLAMA_TIMEOUT_MS },
    },
    embeddings,
    docsDir: e.DOCS_DIR,
    indexPath: e.INDEX_PATH,
    registerPath: e.REGISTER_PATH ?? join(dirname(e.INDEX_PATH), "obligations.json"),
    records: { dir: e.RECORDS_DIR ?? join(dirname(e.INDEX_PATH), "records"), retentionDays: e.RECORDS_RETENTION_DAYS },
    chunking: { maxChars: e.CHUNK_MAX_CHARS, overlapChars: e.CHUNK_OVERLAP_CHARS },
    sanitizeOnIngest: e.INGEST_SANITIZE === "true",
    redact: { secrets: e.REDACT_SECRETS === "true", personal: e.REDACT_PERSONAL_DATA === "true" },
    scan: e.FILE_SCANNER === "clamav" ? { scanner: "clamav", address: e.CLAMAV_ADDRESS!, timeoutMs: 60_000 } : { scanner: "none" },
    retrieval: { topK: e.RETRIEVAL_TOP_K, minScore: e.RETRIEVAL_MIN_SCORE },
    answerReuse: e.ANSWER_REUSE === "true",
    preparedAnswersPath: e.PREPARED_ANSWERS_PATH,
    extraction: { maxAttempts: e.EXTRACTION_MAX_ATTEMPTS },
    pricing,
    encryption: { masterKeyFile: e.MASTER_KEY_FILE, keysPath: join(dirname(e.INDEX_PATH), "data-keys.json"), ...LOCAL },
    traceLogPath: e.TRACE_LOG_PATH,
    ingestReportDir: e.INGEST_REPORT_DIR,
    audit: { mode: e.AUDIT_LOG_CONTENT, dir: e.AUDIT_LOG_DIR, hashSecret: e.AUDIT_HASH_SECRET, retentionDays: e.AUDIT_RETENTION_DAYS },
    report: {
      dir: e.REPORT_DIR,
      webhookUrl: e.REPORT_WEBHOOK_URL,
      thresholds: {
        maxErrorRate: e.REPORT_MAX_ERROR_RATE,
        maxP95Ms: e.REPORT_MAX_P95_MS,
        maxRetrievalDeclineRate: e.REPORT_MAX_RETRIEVAL_DECLINE_RATE,
      },
    },
  };
}

/** Only for several organisations in one install; kept out of AppConfig, so the admin address never travels with it. */
export function databaseUrls(env: Record<string, string | undefined> = process.env): { url: string | undefined; adminUrl: string | undefined } {
  return { url: env["DATABASE_URL"]?.trim() || undefined, adminUrl: env["DATABASE_ADMIN_URL"]?.trim() || undefined };
}

/** Which way the server starts. Anything but the two words is an error: a typo must not open the other mode. */
export function tenancy(env: Record<string, string | undefined> = process.env): "single" | "multi" {
  const value = env["TENANCY"]?.trim() || "single";
  if (value !== "single" && value !== "multi") throw new AppError("CONFIG", `TENANCY must be "single" or "multi", not "${value}".`);
  return value;
}
