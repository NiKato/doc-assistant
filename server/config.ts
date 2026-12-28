import { z } from "zod";
import type { AppConfig } from "../src/config";
import { AppError } from "../src/errors";

export interface ApiKey {
  /** Who the key belongs to, e.g. "anna" or "intranet-app". Shows up in request logs (and the audit log later). */
  label: string;
  key: string;
}

/** What one request may bring, and how many may wait: the same for one organisation and for several. */
export interface ServerLimits {
  maxBodyBytes: number;
  maxBatchFiles: number;
  /** Model calls allowed at once. A CPU-bound local model does one at a time; more just queue inside Ollama and time out. */
  llmConcurrency: number;
  /** Requests allowed to wait for a model slot before the server answers 503 "busy". */
  maxQueue: number;
}

export interface ServerConfig extends ServerLimits {
  host: string;
  port: number;
  keys: ApiKey[];
  adminKeys: ApiKey[];
  /** Reload the index when the index file is replaced, e.g. by `npm run sync` run from the command line. */
  watchIndex: boolean;
  /** Test sets the admin page can run: <evalsDir>/dataset.jsonl and <evalsDir>/clients/<name>/dataset.jsonl. */
  evalsDir: string;
  /** Where eval runs started from the API build their own index. */
  evalIndexDir: string;
}

const optionalInt = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : Number(v)))
  .pipe(z.number().int().positive().optional());

const Env = z.object({
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: optionalInt,
  API_KEYS: z.string().optional(),
  ADMIN_API_KEYS: z.string().optional(),
  API_MAX_BODY_MB: optionalInt,
  API_MAX_BATCH_FILES: optionalInt,
  LLM_CONCURRENCY: optionalInt,
  API_MAX_QUEUE: optionalInt,
  API_WATCH_INDEX: z.enum(["true", "false"]).optional(),
  EVALS_DIR: z.string().default("evals"),
  EVAL_INDEX_DIR: z.string().default("evals/.index"),
});

/** "anna:k1,intranet:k2" → keys. Keys must be long enough to not be guessable. */
export function parseKeys(raw: string | undefined, name: string): ApiKey[] {
  if (!raw?.trim()) return [];
  return raw.split(",").map((pair) => {
    const i = pair.indexOf(":");
    const label = pair.slice(0, i).trim();
    const key = pair.slice(i + 1).trim();
    if (i <= 0 || !label || !key) throw new AppError("CONFIG", `${name}: expected "label:key,label:key", got an entry without a label`);
    if (key.length < 24) throw new AppError("CONFIG", `${name}: key for "${label}" is shorter than 24 characters`);
    return { label, key };
  });
}

function read(env: NodeJS.ProcessEnv) {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    throw new AppError("CONFIG", `Invalid server configuration: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

export function serverLimits(app: AppConfig, env: NodeJS.ProcessEnv = process.env): ServerLimits {
  const e = read(env);
  return {
    maxBodyBytes: (e.API_MAX_BODY_MB ?? 20) * 1024 * 1024,
    maxBatchFiles: e.API_MAX_BATCH_FILES ?? 50,
    llmConcurrency: e.LLM_CONCURRENCY ?? (app.llm.provider === "ollama" ? 1 : 4),
    maxQueue: e.API_MAX_QUEUE ?? 20,
  };
}

export function loadServerConfig(app: AppConfig, env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const e = read(env);
  const keys = parseKeys(e.API_KEYS, "API_KEYS");
  const adminKeys = parseKeys(e.ADMIN_API_KEYS, "ADMIN_API_KEYS");
  if (keys.length === 0 && adminKeys.length === 0) {
    throw new AppError("CONFIG", "No access key is set, and the app does not run without one. On your own computer, run: npm run setup. Elsewhere, set ADMIN_API_KEYS or API_KEYS (see .env.example).");
  }
  return {
    host: e.API_HOST,
    port: e.API_PORT ?? 8080,
    keys,
    adminKeys,
    ...serverLimits(app, env),
    watchIndex: e.API_WATCH_INDEX !== "false",
    evalsDir: e.EVALS_DIR,
    evalIndexDir: e.EVAL_INDEX_DIR,
  };
}
