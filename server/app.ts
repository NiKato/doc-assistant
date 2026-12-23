/**
 * HTTP API over the service, on node:http (no framework).
 *
 *   GET  /                       the web page for staff (server/ui/), plus its script, styles and fonts under /ui/
 *   GET  /health                 200 when the index loads and the model server answers (details and role need a key)
 *   GET  /documents              what the assistant answers from: id, version, passages, removed hidden instructions,
 *                                plus archived documents
 *   GET  /obligations?format=json|csv   the obligations register: lines read from each document, with their checks
 *   POST /ask                    {"question": "...", "fresh"?: true} → QaResult; with Accept: application/x-ndjson,
 *                                one JSON event per line while there is a wait: queued, passages, then result
 *   POST /warm                   get a local model ready because a question is coming → {"warming": true|false}, at once
 *   GET  /extract/kinds          record types and their fields (policy, contract, invoice, custom)
 *   POST /extract?kind=contract&filename=contract.pdf   body = the file's bytes → ExtractionResult
 *   POST /extract                JSON: {"kind", "text"} or {"kind", "filename", "base64"}; kind "custom" adds "fields"
 *   POST /extract/batch?format=json|csv   {"kind": "policy", "fields"?: [...], "files": [...]}; each file is {"filename", "base64"},
 *                                {"source"} (a document already in the app), {"text"} or {"example"} (see /extract/kinds)
 *                                "save": true keeps each record for this key; it then comes with an "id"
 *   GET  /records?format=json|csv&kind=   the records saved with this key, newest first (csv: with their values)
 *   GET  /records/<id>           one of them, with its values
 *   DELETE /records/<id>         delete it for good
 *   POST /records/<id>/changes   {"field": "total", "value": 5} or {"field": "total", "confirm": true}: correct or confirm a value
 *   DELETE /records/<id>/changes?field=   take that back
 *   POST /extract/review         {"items": [...from a batch], "changes": [{"item": 0, "field": "total", "value": 5} or {..., "confirm": true}]}
 *
 * Admin key only:
 *   POST   /admin/reindex                      sync the documents folder and swap in the new index
 *   POST   /admin/documents?filename=a/b.pdf   body = the file's bytes: add, or replace (new version); then sync
 *   POST   /admin/samples                      copy the fictional sample documents into an empty documents folder; then sync
 *   DELETE /admin/samples                      take them out again; then sync
 *   POST   /admin/documents/archive            {"source"}: stop answering from it, keep the file; then sync
 *   POST   /admin/documents/restore            {"source"}: bring an archived document back; then sync
 *   DELETE /admin/documents?source=a/b.pdf     delete the file for good; then sync
 *   POST   /admin/obligations                  {"sources"?: [...]}: read documents into the register in the background
 *                                              (default: new and changed ones); progress is in GET /obligations
 *   DELETE /admin/obligations                  stop after the document being read now
 *   POST   /admin/obligations/review           {"source","id","verdict":"confirmed"|"removed","requirement"?,"who"?,"deadline"?,"kind"?,"useReplacement"?}:
 *                                              a person's decision on a line, or on a sentence without one
 *   DELETE /admin/obligations/review?source=&id=   take the decision back
 *   GET    /admin/audit?since=&until=&type=&status=&user=&limit=   audit records, newest first
 *   GET    /admin/evals                        test sets, recent runs, past results
 *   POST   /admin/evals                        {"dataset", "mode": "retrieval-only"|"full"} → a run (one at a time)
 *   GET    /admin/evals/<id>                   a run's progress, output and summary
 *
 * Every question and extraction is written to the audit log under the key's label (see src/observability/audit.ts).
 * Auth: `Authorization: Bearer <key>`. Keys come from API_KEYS / ADMIN_API_KEYS; admin keys can call every route.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { AppConfig } from "../src/config";
import { AppError } from "../src/errors";
import { extractionResultsToCsv, type BatchItem } from "../src/extraction/export";
import { extractionExamples, readExample } from "../src/extraction/examples";
import { applyReview, FieldChange, ReviewRequest } from "../src/extraction/review";
import { describeKinds, resolveSpec } from "../src/extraction/schemas";
import { readAuditRecords, type AuditRecord } from "../src/observability/audit";
import type { ExtractionRequest, KnowledgeService } from "../src/service";
import type { ApiKey, ServerConfig } from "./config";
import { registerToCsv } from "../src/register/register";
import { EvalJobs } from "./evalJobs";
import { RegisterRun } from "./registerRun";

/**
 * The page, script, stylesheet and fonts: read once at start-up, served from memory. A fixed map, so no
 * request path ever reaches the file system.
 */
const UI_DIR = join(import.meta.dirname, "ui");
const FONT = { type: "font/woff2", cache: "public, max-age=604800" };
const UI_FILES: Record<string, { file: string; type: string; cache?: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/ui/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/ui/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/ui/fonts/atkinson-hyperlegible-next-latin.woff2": { file: "fonts/atkinson-hyperlegible-next-latin.woff2", ...FONT },
  "/ui/fonts/atkinson-hyperlegible-mono-latin.woff2": { file: "fonts/atkinson-hyperlegible-mono-latin.woff2", ...FONT },
};

/**
 * Strict policy for the page: only this server's own script, styles and API, no inline code, no framing.
 * Document text shown in the page is inserted as text, and this policy is the second line of defence.
 */
const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self' data:; " +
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

  /** `onQueued` hears how many requests are ahead, if this one has to wait. */
  async run<T>(fn: () => Promise<T>, onQueued?: (ahead: number) => void): Promise<T> {
    if (this.active >= this.concurrency) {
      if (this.waiting.length >= this.maxQueue) {
        throw new HttpError(503, "BUSY", "The model is busy; try again shortly.", { "retry-after": "10" });
      }
      onQueued?.(this.active + this.waiting.length);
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
  LLM_BUDGET: 503,
  LLM_API: 502,
  LLM_REFUSAL: 422,
  LLM_TRUNCATED: 502,
  LLM_INVALID_OUTPUT: 502,
  NOT_FOUND: 404,
  CONFLICT: 409,
  READ_ONLY: 409,
  CONFIG: 500,
};

const Review = z.object({
  source: z.string().min(1),
  id: z.string().min(1),
  verdict: z.enum(["confirmed", "removed"]),
  requirement: z.string().trim().min(1).max(1000).optional(),
  deadline: z.string().max(200).nullable().optional(),
  who: z.string().max(200).nullable().optional(),
  kind: z.enum(["duty", "permission"]).optional(),
  useReplacement: z.boolean().optional(),
});

export interface ApiDeps {
  service: KnowledgeService;
  app: AppConfig;
  server: ServerConfig;
  /** For /health. Defaults to probing Ollama's /api/version; cloud providers aren't probed (no free endpoint). */
  checkLlm?: () => Promise<boolean>;
  log?: (line: Record<string, unknown>) => void;
  /** Eval runs from the admin page. Defaults to the real runner over server.evalsDir. */
  evals?: EvalJobs;
  /** True if the program files are newer than this process; admins are told to restart. */
  outdated?: () => boolean;
}

export function createApiHandler(deps: ApiDeps) {
  const { service, app, server } = deps;
  const limiter = new Limiter(server.llmConcurrency, server.maxQueue);
  const evals = deps.evals ?? new EvalJobs({ evalsDir: server.evalsDir, indexDir: server.evalIndexDir });
  const registerRun = new RegisterRun(service, (fn) => limiter.run(fn));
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
    Object.entries(UI_FILES).map(([path, f]) => [path, { body: readFileSync(join(UI_DIR, f.file)), type: f.type, cache: f.cache ?? "no-cache" }]),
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
    const requireAdmin = () => {
      requireUser();
      if (!user!.admin) throw new HttpError(403, "FORBIDDEN", "Admin key required");
    };
    const ctx = () => ({ userId: user!.label });

    const page = ui[url.pathname];
    if (page) {
      needs("GET");
      res.writeHead(200, { "content-type": page.type, "cache-control": page.cache, ...PAGE_HEADERS });
      return res.end(page.body);
    }

    if (path === "/health") {
      needs("GET");
      let index: Record<string, unknown>;
      let indexOk = true;
      try {
        await service.getRetriever();
        index = { ok: true, embedder: service.embedder.id, documents: await service.documentCount() };
      } catch (err) {
        indexOk = false;
        // Nothing indexed yet, as opposed to an index that is damaged or was made with another model.
        index = { ok: false, error: (err as Error).message, missing: (err as { code?: string }).code === "INDEX_MISSING" };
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
            role: user.admin ? "admin" : "user",
            extractionKinds: describeKinds().map((k) => k.kind),
            dataLocation: dataLocation(app),
            samples: await service.samples(),
            outdated: user.admin && (deps.outdated?.() ?? false),
          }
        : { status: ok ? "ok" : "degraded" };
      return send(res, ok ? 200 : 503, body);
    }

    if (path === "/documents") {
      needs("GET");
      requireUser();
      return send(res, 200, await service.documents());
    }

    if (path === "/obligations") {
      needs("GET");
      requireUser();
      const documents = await service.obligations();
      if (url.searchParams.get("format") === "csv") {
        res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store", "content-disposition": 'attachment; filename="obligations.csv"' });
        return res.end(registerToCsv(documents));
      }
      return send(res, 200, { documents, run: registerRun.state });
    }

    if (path === "/admin/obligations") {
      requireAdmin();
      if (req.method === "DELETE") return send(res, 200, { run: registerRun.stop() });
      needs("POST");
      const { sources } = ((await readJson(req, server.maxBodyBytes)) ?? {}) as { sources?: unknown };
      if (sources !== undefined && !(Array.isArray(sources) && sources.length && sources.every((x) => typeof x === "string"))) {
        throw new HttpError(400, "INPUT", '"sources" must be a list of paths as in GET /documents, or left out for all new and changed documents');
      }
      return send(res, 202, { run: await registerRun.start(sources as string[] | undefined, ctx().userId) });
    }

    if (path === "/admin/obligations/review") {
      requireAdmin();
      if (req.method === "DELETE") {
        const [source, id] = [url.searchParams.get("source"), url.searchParams.get("id")];
        if (!source || !id) throw new HttpError(400, "INPUT", "Add ?source= and &id= as listed in GET /obligations");
        return send(res, 200, { document: await service.undoObligationReview(source, id, ctx()) });
      }
      needs("POST");
      const body = Review.safeParse(await readJson(req, server.maxBodyBytes));
      if (!body.success) throw new HttpError(400, "INPUT", body.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
      const { source, id, ...input } = body.data;
      return send(res, 200, { document: await service.reviewObligation(source, id, input, ctx()) });
    }

    if (path === "/ask") {
      needs("POST");
      requireUser();
      const body = await readJson(req, server.maxBodyBytes);
      const { question, fresh = false } = body as { question?: unknown; fresh?: unknown };
      if (typeof question !== "string" || typeof fresh !== "boolean") {
        throw new HttpError(400, "INPUT", 'Body must be {"question": "..."}, optionally with "fresh": true');
      }
      // An earlier answer needs no model, so it doesn't wait behind questions that do.
      const earlier = fresh ? undefined : await service.recall(question, ctx());
      if (!earlier && req.headers.accept?.includes("application/x-ndjson")) {
        // The status line goes out with the first event, so a full queue is still a plain 503.
        const event = (e: Record<string, unknown>) => {
          if (!res.headersSent) {
            res.writeHead(200, {
              "content-type": "application/x-ndjson; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              "x-accel-buffering": "no", // nginx would otherwise hold the events back until the end
            });
          }
          res.write(`${JSON.stringify(e)}\n`);
        };
        const result = await limiter.run(
          () => service.ask(question, ctx(), { fresh, onPassages: (passages) => event({ event: "passages", passages }) }),
          (ahead) => event({ event: "queued", ahead }),
        );
        if (res.headersSent) {
          event({ event: "result", result });
          return void res.end();
        }
        // Nothing to report on the way (declined by the search, or failed before it): plain JSON, as without streaming.
        return send(res, result.status === "error" ? (STATUS_BY_CODE[result.code] ?? 500) : 200, result);
      }
      const result = earlier ?? (await limiter.run(() => service.ask(question, ctx(), { fresh })));
      return send(res, result.status === "error" ? (STATUS_BY_CODE[result.code] ?? 500) : 200, result);
    }

    if (path === "/warm") {
      needs("POST");
      requireUser();
      // If the model is at work for someone, it is loaded, and their request matters more.
      const warming = limiter.stats.active === 0 ? service.warmUp() : undefined;
      warming?.catch((err) => log({ level: "warn", msg: "warm-up failed", error: (err as Error).message }));
      return send(res, 202, { warming: warming !== undefined });
    }

    if (path === "/extract/kinds") {
      needs("GET");
      requireUser();
      return send(res, 200, { kinds: describeKinds(), examples: extractionExamples() });
    }

    if (path === "/extract") {
      needs("POST");
      requireUser();
      let result;
      if ((req.headers["content-type"] ?? "").startsWith("application/json")) {
        const body = (await readJson(req, server.maxBodyBytes)) as { kind?: unknown; fields?: unknown; text?: unknown; filename?: unknown; base64?: unknown };
        const kind = extractionRequest(body.kind ?? url.searchParams.get("kind"), body.fields);
        if (typeof body.text === "string") {
          const text = body.text;
          result = await limiter.run(() => service.extract(kind, text, ctx()));
        } else if (typeof body.filename === "string" && typeof body.base64 === "string") {
          const { filename } = body;
          const bytes = Buffer.from(body.base64, "base64");
          if (bytes.length === 0) throw new HttpError(400, "INPUT", "The file is empty");
          result = await limiter.run(() => service.extractBytes(kind, bytes, filename, ctx()));
        } else {
          throw new HttpError(400, "INPUT", 'JSON body must have "text", or "filename" and "base64"; or send the file\'s bytes with ?filename=');
        }
      } else {
        const kind = extractionRequest(url.searchParams.get("kind"), undefined);
        const filename = url.searchParams.get("filename");
        if (!filename) throw new HttpError(400, "INPUT", "Add ?filename=<name.ext> so the file type is known");
        const bytes = await readBody(req, server.maxBodyBytes);
        if (bytes.length === 0) throw new HttpError(400, "INPUT", "Empty request body");
        result = await limiter.run(() => service.extractBytes(kind, bytes, filename, ctx()));
      }
      return send(res, result.status === "error" ? (STATUS_BY_CODE[result.code] ?? 500) : 200, result);
    }

    if (path === "/extract/batch") {
      needs("POST");
      requireUser();
      const format = url.searchParams.get("format") ?? "json";
      if (format !== "json" && format !== "csv") throw new HttpError(400, "INPUT", "format must be json or csv");
      const body = (await readJson(req, server.maxBodyBytes)) as { kind?: unknown; fields?: unknown; files?: unknown; save?: unknown };
      const kind = extractionRequest(body.kind, body.fields);
      if (body.save !== undefined && typeof body.save !== "boolean") throw new HttpError(400, "INPUT", "save must be true or false");
      if (!Array.isArray(body.files) || body.files.length === 0) throw new HttpError(400, "INPUT", "files must be a non-empty array");
      if (body.files.length > server.maxBatchFiles) {
        throw new HttpError(400, "INPUT", `At most ${server.maxBatchFiles} files per batch (got ${body.files.length})`);
      }
      const files = await Promise.all(
        body.files.map(async (f, i) => {
          const { filename, base64, source, text, example } = (f ?? {}) as Record<string, unknown>;
          if (typeof filename === "string" && typeof base64 === "string") return { filename, bytes: Buffer.from(base64, "base64") };
          if (typeof source === "string") return { ...(await service.documentFile(source)), source };
          if (typeof text === "string") return { filename: "pasted-text.txt", bytes: Buffer.from(text, "utf8") };
          if (typeof example === "string") return readExample(example);
          throw new HttpError(400, "INPUT", `files[${i}] must be {"filename": "...", "base64": "..."}, {"source": "..."}, {"text": "..."} or {"example": "..."}`);
        }),
      );
      // One file at a time through the limiter, so a big batch doesn't starve people asking questions.
      const items: (BatchItem & { id?: string; notSaved?: true })[] = [];
      for (const f of files) {
        const result = await limiter.run(() => service.extractBytes(kind, f.bytes, f.filename, ctx()));
        const item: (typeof items)[number] = { file: f.filename, result };
        items.push(item);
        if (!body.save || result.status === "error") continue;
        try {
          // The path in the app, not a changed spelling of it, so that deleting the document finds the record.
          Object.assign(item, await service.saveRecord({ kind, file: f.filename, ...("source" in f ? { source: f.filename } : {}), result }, ctx()));
        } catch (err) {
          // Reading took minutes: hand the record over even if it can't be kept.
          log({ level: "error", msg: "record not saved", error: String(err) });
          item.notSaved = true;
        }
      }
      if (format === "csv") {
        res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="extraction.csv"' });
        return res.end(extractionResultsToCsv(items));
      }
      const counts = countByStatus(items);
      // csv=1 adds the CSV export to the JSON response, so a UI can offer both downloads from one run.
      return send(res, 200, url.searchParams.get("csv") === "1" ? { counts, items, csv: extractionResultsToCsv(items) } : { counts, items });
    }

    if (path === "/extract/review") {
      needs("POST");
      requireUser();
      const body = ReviewRequest.safeParse(await readJson(req, server.maxBodyBytes));
      if (!body.success) throw new HttpError(400, "INPUT", body.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      const items = applyReview(body.data);
      return send(res, 200, { counts: countByStatus(items), items, csv: extractionResultsToCsv(items) });
    }

    if (path === "/records") {
      needs("GET");
      requireUser();
      if (url.searchParams.get("format") !== "csv") return send(res, 200, { records: await service.savedRecords(ctx()) });
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store", "content-disposition": 'attachment; filename="records.csv"' });
      return res.end(extractionResultsToCsv(await service.savedRecordItems(ctx(), url.searchParams.get("kind") ?? undefined)));
    }

    const saved = /^\/records\/([^/]+)(\/changes)?$/.exec(path);
    if (saved) {
      requireUser();
      const id = saved[1]!;
      if (!saved[2]) {
        if (req.method === "GET") return send(res, 200, await service.savedRecord(id, ctx()));
        if (req.method !== "DELETE") throw new HttpError(405, "METHOD_NOT_ALLOWED", "Use GET to open a record or DELETE to remove it", { allow: "GET, DELETE" });
        await service.deleteRecord(id, ctx());
        return send(res, 200, { deleted: id });
      }
      if (req.method === "DELETE") {
        const field = url.searchParams.get("field");
        if (!field) throw new HttpError(400, "INPUT", "Add ?field=<name>");
        return send(res, 200, await service.undoRecordChange(id, field, ctx()));
      }
      if (req.method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "Use POST to change a value or DELETE to take the change back", { allow: "POST, DELETE" });
      const body = FieldChange.safeParse(await readJson(req, server.maxBodyBytes));
      if (!body.success) throw new HttpError(400, "INPUT", body.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      return send(res, 200, await service.changeRecord(id, body.data, ctx()));
    }

    if (path === "/admin/reindex") {
      needs("POST");
      requireAdmin();
      const result = await service.sync();
      return send(res, 200, result);
    }

    if (path === "/admin/documents") {
      requireAdmin();
      if (req.method === "POST") {
        const filename = url.searchParams.get("filename");
        if (!filename) throw new HttpError(400, "INPUT", "Add ?filename=<name.ext> (a path inside the documents folder is allowed: policies/travel.pdf)");
        const bytes = await readBody(req, server.maxBodyBytes);
        return send(res, 200, await service.uploadDocument(filename, bytes, ctx()));
      }
      if (req.method === "DELETE") {
        const source = url.searchParams.get("source");
        if (!source) throw new HttpError(400, "INPUT", "Add ?source=<path as listed in /documents>");
        return send(res, 200, await service.deleteDocument(source, ctx()));
      }
      throw new HttpError(405, "METHOD_NOT_ALLOWED", "Use POST to upload or DELETE to remove", { allow: "POST, DELETE" });
    }

    if (path === "/admin/samples") {
      requireAdmin();
      if (req.method === "POST") return send(res, 200, await service.loadSamples(ctx()));
      if (req.method === "DELETE") return send(res, 200, await service.removeSamples(ctx()));
      throw new HttpError(405, "METHOD_NOT_ALLOWED", "Use POST to load the samples or DELETE to remove them", { allow: "POST, DELETE" });
    }

    if (path === "/admin/documents/archive" || path === "/admin/documents/restore") {
      needs("POST");
      requireAdmin();
      const source = ((await readJson(req, server.maxBodyBytes)) as { source?: unknown }).source;
      if (typeof source !== "string") throw new HttpError(400, "INPUT", 'Body must be {"source": "path as listed in /documents"}');
      const result = path.endsWith("archive") ? await service.archiveDocument(source, ctx()) : await service.restoreDocument(source, ctx());
      return send(res, 200, result);
    }

    if (path === "/admin/audit") {
      needs("GET");
      requireAdmin();
      const q = url.searchParams;
      const day = (name: string) => {
        const v = q.get(name);
        if (v !== null && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, "INPUT", `${name} must be YYYY-MM-DD`);
        return v ?? undefined;
      };
      const type = q.get("type");
      if (type !== null && !["qa", "extract", "record", "document", "register"].includes(type)) throw new HttpError(400, "INPUT", "type must be qa, extract, record, document or register");
      const limit = Math.min(Math.max(Number(q.get("limit") ?? 200) || 200, 1), 1000);
      const records = await readAuditRecords(app.audit.dir, {
        since: day("since"),
        until: day("until"),
        type: (type ?? undefined) as AuditRecord["type"] | undefined,
        status: q.get("status") ?? undefined,
        userId: q.get("user") ?? undefined,
        limit,
      });
      return send(res, 200, { mode: service.audit.mode, count: records.length, records });
    }

    if (path === "/admin/evals") {
      requireAdmin();
      if (req.method === "GET") {
        const datasets = await evals.datasets();
        const history = Object.fromEntries(await Promise.all(datasets.map(async (d) => [d.id, await evals.history(d.id)] as const)));
        return send(res, 200, { datasets: datasets.map(({ id, cases }) => ({ id, cases })), runs: evals.list().map(withoutOutput), history });
      }
      needs("POST");
      const body = (await readJson(req, server.maxBodyBytes)) as { dataset?: unknown; mode?: unknown };
      if (typeof body.dataset !== "string") throw new HttpError(400, "INPUT", 'Body must be {"dataset": "<id from GET /admin/evals>", "mode": "retrieval-only"|"full"}');
      const mode = body.mode ?? "retrieval-only";
      if (mode !== "retrieval-only" && mode !== "full") throw new HttpError(400, "INPUT", 'mode must be "retrieval-only" or "full"');
      try {
        return send(res, 202, await evals.start(body.dataset, mode));
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "BUSY") throw new HttpError(409, "BUSY", (err as Error).message);
        if (code === "NOT_FOUND") throw new HttpError(404, "NOT_FOUND", (err as Error).message);
        throw err;
      }
    }

    if (path.startsWith("/admin/evals/")) {
      needs("GET");
      requireAdmin();
      const job = evals.get(path.slice("/admin/evals/".length));
      if (!job) throw new HttpError(404, "NOT_FOUND", "No such eval run");
      return send(res, 200, job);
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
      } else if (err instanceof AppError && STATUS_BY_CODE[err.code]) {
        // Expected failures from the service (unknown document, read-only folder, unparseable upload…).
        send(res, STATUS_BY_CODE[err.code]!, { status: "error", code: err.code, message: err.message });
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

/** A built-in kind, or custom fields. Validated here so a bad request is a 400 before any model work. */
function extractionRequest(kind: unknown, fields: unknown): ExtractionRequest {
  try {
    resolveSpec(kind, fields);
  } catch (err) {
    throw new HttpError(400, "INPUT", (err as Error).message);
  }
  return kind === "custom" ? { custom: fields } : (kind as ExtractionRequest);
}

/** Run lists leave out the output lines; GET /admin/evals/<id> has them. */
function withoutOutput({ output: _, ...job }: import("./evalJobs").EvalJob) {
  return job;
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

function countByStatus(items: BatchItem[]) {
  const counts = { ok: 0, incomplete: 0, invalid: 0, error: 0 };
  for (const it of items) counts[it.result.status] += 1;
  return counts;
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
