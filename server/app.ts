/**
 * HTTP API over the service, on node:http (no framework).
 *
 *   GET  /                       the web page for staff (server/ui/), plus /ui/app.js and /ui/app.css
 *   GET  /documents              what the assistant answers from: documents, passages, removed hidden instructions
 *   GET  /health                 200 when the index loads and the model server answers (details need a key)
 *   POST /ask                    {"question": "..."} → QaResult
 *   POST /extract?kind=policy&filename=contract.pdf   body = the file's bytes → ExtractionResult
 *   POST /extract?kind=policy    {"text": "..."} (Content-Type: application/json) → ExtractionResult
 *   POST /extract/batch?format=json|csv   {"kind": "policy", "files": [{"filename": "...", "base64": "..."}]}
 *   POST /admin/reindex          sync the documents folder and swap in the new index (admin key)
 *
 * Every question and extraction is written to the audit log under the key's label (see src/observability/audit.ts).
 * Auth: `Authorization: Bearer <key>`. Keys come from API_KEYS / ADMIN_API_KEYS; admin keys can call every route.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppConfig } from "../src/config";
import { extractionResultsToCsv, type BatchItem } from "../src/extraction/export";
import { type ExtractionKind, extractionSpecs } from "../src/extraction/schemas";
import type { KnowledgeService } from "../src/service";
import type { ApiKey, ServerConfig } from "./config";

/**
 * The page, script and stylesheet: read once at start-up, served from memory. A fixed map, so no
 * request path ever reaches the file system.
 */
const UI_DIR = join(import.meta.dirname, "ui");
const UI_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/ui/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/ui/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
};

/**
 * Strict policy for the page: only this server's own script, styles and API, no inline code, no framing.
 * Document text shown in the page is inserted as text, and this policy is the second line of defence.
 */
const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; " +
    "form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
};

/**
 * Where documents and questions are processed, for the page to state plainly. "self-hosted" means
 * the model servers you run (Ollama, at the configured host); "cloud" names the providers involved.
 */
export function dataLocation(app: AppConfig): { mode: "self-hosted" | "cloud"; processors: string[] } {
  const processors: string[] = [];
  if (app.llm.provider === "anthropic") processors.push("Anthropic (answers)");
  if (app.embeddings.provider === "voyage") processors.push("Voyage AI (search)");
  return processors.length
    ? { mode: "cloud", processors }
    : { mode: "self-hosted", processors: [app.llm.provider === "ollama" ? `Ollama at ${new URL(app.llm.ollama.host).hostname}` : app.llm.provider] };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** Caps concurrent model work and the queue in front of it. Overflow fails fast instead of piling up timeouts. */
export class Limiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(
    private readonly concurrency: number,
    private readonly maxQueue: number,
  ) {}

  get stats() {
    return { active: this.active, queued: this.waiting.length, concurrency: this.concurrency, maxQueue: this.maxQueue };
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) {
      if (this.waiting.length >= this.maxQueue) {
        throw new HttpError(503, "BUSY", "The model is busy; try again shortly.", { "retry-after": "10" });
      }
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // hand the slot over directly
      else this.active -= 1;
    }
  }
}

/** HTTP status for an AppError code inside a result. Expected outcomes (answered, declined…) are 200. */
const STATUS_BY_CODE: Record<string, number> = {
  INPUT: 400,
  INGEST: 422, // the file could not be parsed (corrupt PDF, broken JSON…): the client's file, not a server fault
  INDEX_MISSING: 503,
  INDEX_INCOMPATIBLE: 503,
  LLM_UNAVAILABLE: 503,
  EMBEDDING_API: 503,
  LLM_RATE_LIMIT: 429,
  LLM_AUTH: 502,
  LLM_BAD_REQUEST: 502,
  LLM_API: 502,
  LLM_REFUSAL: 422,
  LLM_TRUNCATED: 502,
  LLM_INVALID_OUTPUT: 502,
};

export interface ApiDeps {
  service: KnowledgeService;
  app: AppConfig;
  server: ServerConfig;
  /** For /health. Defaults to probing Ollama's /api/version; cloud providers aren't probed (no free endpoint). */
  checkLlm?: () => Promise<boolean>;
  log?: (line: Record<string, unknown>) => void;
}

export function createApiHandler(deps: ApiDeps) {
  const { service, app, server } = deps;
  const limiter = new Limiter(server.llmConcurrency, server.maxQueue);
  const log = deps.log ?? ((line) => console.log(JSON.stringify(line)));
  const checkLlm =
    deps.checkLlm ??
    (async () => {
      if (app.llm.provider !== "ollama") return true;
      try {
        return (await fetch(`${app.llm.ollama.host}/api/version`, { signal: AbortSignal.timeout(2000) })).ok;
      } catch {
        return false;
      }
    });
  const ui = Object.fromEntries(
    Object.entries(UI_FILES).map(([path, f]) => [path, { body: readFileSync(join(UI_DIR, f.file)), type: f.type }]),
  );
  const userKeys = server.keys.map((k) => ({ ...k, admin: false, digest: digest(k.key) }));
  const adminKeys = server.adminKeys.map((k) => ({ ...k, admin: true, digest: digest(k.key) }));

  function authenticate(req: IncomingMessage): (ApiKey & { admin: boolean }) | undefined {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
    if (!m) return undefined;
    const d = digest(m[1]!.trim());
    // Compare fixed-length digests in constant time, and check every key, so timing reveals nothing.
    let found: (ApiKey & { admin: boolean }) | undefined;
    for (const k of [...adminKeys, ...userKeys]) if (timingSafeEqual(k.digest, d) && !found) found = k;
    return found;
  }

  async function route(req: IncomingMessage, res: ServerResponse, url: URL, user: ReturnType<typeof authenticate>) {
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const needs = (method: string) => {
      if (req.method !== method) throw new HttpError(405, "METHOD_NOT_ALLOWED", `Use ${method} for ${path}`, { allow: method });
    };
    const requireUser = () => {
      if (!user) throw new HttpError(401, "UNAUTHORIZED", "Missing or invalid API key", { "www-authenticate": "Bearer" });
    };

    const page = ui[url.pathname];
    if (page) {
      needs("GET");
      res.writeHead(200, { "content-type": page.type, "cache-control": "no-cache", ...PAGE_HEADERS });
      return res.end(page.body);
    }

    if (path === "/health") {
      needs("GET");
      let index: Record<string, unknown>;
      let indexOk = true;
      try {
        await service.getRetriever();
        index = { ok: true, embedder: service.embedder.id };
      } catch (err) {
        indexOk = false;
        index = { ok: false, error: (err as Error).message };
      }
      const llmOk = await checkLlm();
      const ok = indexOk && llmOk;
      const body = user
        ? {
            status: ok ? "ok" : "degraded",
            index,
            llm: { ok: llmOk, provider: app.llm.provider, model: app.llm.model },
            queue: limiter.stats,
            audit: { mode: service.audit.mode, writeErrors: service.audit.writeErrors },
            extractionKinds: Object.keys(extractionSpecs),
            dataLocation: dataLocation(app),
          }
        : { status: ok ? "ok" : "degraded" };
      return send(res, ok ? 200 : 503, body);
    }

    if (path === "/documents") {
      needs("GET");
      requireUser();
      return send(res, 200, await service.documents());
    }

    if (path === "/ask") {
      needs("POST");
      requireUser();
      const body = await readJson(req, server.maxBodyBytes);
      const question = (body as { question?: unknown }).question;
      if (typeof question !== "string") throw new HttpError(400, "INPUT", 'Body must be {"question": "..."}');
      const result = await limiter.run(() => service.ask(question, { userId: user!.label }));
      return send(res, result.status === "error" ? (STATUS_BY_CODE[result.code] ?? 500) : 200, result);
    }

    if (path === "/extract") {
      needs("POST");
      requireUser();
      const kind = extractionKind(url.searchParams.get("kind"));
      let result;
      if ((req.headers["content-type"] ?? "").startsWith("application/json")) {
        const text = (await readJson(req, server.maxBodyBytes) as { text?: unknown }).text;
        if (typeof text !== "string") throw new HttpError(400, "INPUT", 'JSON body must be {"text": "..."}; to upload a file, send its bytes with ?filename=');
        result = await limiter.run(() => service.extract(kind, text, { userId: user!.label }));
      } else {
        const filename = url.searchParams.get("filename");
        if (!filename) throw new HttpError(400, "INPUT", "Add ?filename=<name.ext> so the file type is known");
        const bytes = await readBody(req, server.maxBodyBytes);
        if (bytes.length === 0) throw new HttpError(400, "INPUT", "Empty request body");
        result = await limiter.run(() => service.extractBytes(kind, bytes, filename, { userId: user!.label }));
      }
      return send(res, result.status === "error" ? (STATUS_BY_CODE[result.code] ?? 500) : 200, result);
    }

    if (path === "/extract/batch") {
      needs("POST");
      requireUser();
      const format = url.searchParams.get("format") ?? "json";
      if (format !== "json" && format !== "csv") throw new HttpError(400, "INPUT", "format must be json or csv");
      const body = (await readJson(req, server.maxBodyBytes)) as { kind?: unknown; files?: unknown };
      const kind = extractionKind(body.kind);
      if (!Array.isArray(body.files) || body.files.length === 0) throw new HttpError(400, "INPUT", "files must be a non-empty array");
      if (body.files.length > server.maxBatchFiles) {
        throw new HttpError(400, "INPUT", `At most ${server.maxBatchFiles} files per batch (got ${body.files.length})`);
      }
      const files = body.files.map((f, i) => {
        const { filename, base64 } = (f ?? {}) as { filename?: unknown; base64?: unknown };
        if (typeof filename !== "string" || typeof base64 !== "string") {
          throw new HttpError(400, "INPUT", `files[${i}] must be {"filename": "...", "base64": "..."}`);
        }
        return { filename, bytes: Buffer.from(base64, "base64") };
      });
      // One file at a time through the limiter, so a big batch doesn't starve people asking questions.
      const items: BatchItem[] = [];
      for (const f of files) items.push({ file: f.filename, result: await limiter.run(() => service.extractBytes(kind, f.bytes, f.filename, { userId: user!.label })) });
      if (format === "csv") {
        res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="extraction.csv"' });
        return res.end(extractionResultsToCsv(items));
      }
      const counts = { ok: 0, invalid: 0, error: 0 };
      for (const it of items) counts[it.result.status] += 1;
      // csv=1 adds the CSV export to the JSON response, so a UI can offer both downloads from one run.
      return send(res, 200, url.searchParams.get("csv") === "1" ? { counts, items, csv: extractionResultsToCsv(items) } : { counts, items });
    }

    if (path === "/admin/reindex") {
      needs("POST");
      requireUser();
      if (!user!.admin) throw new HttpError(403, "FORBIDDEN", "Admin key required");
      const result = await service.sync();
      return send(res, 200, result);
    }

    throw new HttpError(404, "NOT_FOUND", `No route ${path}`);
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    const started = performance.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    const user = authenticate(req);
    try {
      await route(req, res, url, user);
    } catch (err) {
      if (err instanceof HttpError) {
        send(res, err.status, { status: "error", code: err.code, message: err.message }, err.headers);
      } else {
        log({ level: "error", path: url.pathname, error: String(err) });
        send(res, 500, { status: "error", code: "INTERNAL", message: "Internal error" });
      }
    } finally {
      // Request log: who, what route, outcome, time. Never question text or document content.
      log({
        at: new Date().toISOString(),
        method: req.method,
        path: url.pathname,
        status: res.statusCode,
        ms: Math.round(performance.now() - started),
        user: user?.label ?? null,
      });
    }
  };
}

function extractionKind(v: unknown): ExtractionKind {
  if (typeof v === "string" && v in extractionSpecs) return v as ExtractionKind;
  throw new HttpError(400, "INPUT", `kind must be one of: ${Object.keys(extractionSpecs).join(", ")}`);
}

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (res.headersSent) return void res.end();
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > max) throw new HttpError(413, "TOO_LARGE", `Body over ${Math.round(max / 1024 / 1024)} MB`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, "TOO_LARGE", `Body over ${Math.round(max / 1024 / 1024)} MB`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  const raw = await readBody(req, max);
  try {
    const v = JSON.parse(raw.toString("utf8")) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
    return v;
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Body must be a JSON object");
  }
}
