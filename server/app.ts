/**
 * HTTP API over the service, on node:http (no framework).
 *
 *   GET  /                       the web page for staff (server/ui/), plus its script, styles and fonts under /ui/
 *   GET  /health                 200 when the index loads and the model server answers (details and role need a key)
 *   GET  /documents              what the assistant answers from: id, version, passages, removed hidden instructions,
 *                                plus archived documents
 *   POST /documents/link         {"source"} → {"path", "expiresAt"}: where to get the original file, for 60 seconds
 *   GET  /documents/file?link=   the file, always as a download; needs the same key or person as the link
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
 *                                              &access=restricted: only for people listed below (several organisations only)
 *   GET    /admin/documents/access?source=     who may read it
 *   POST   /admin/documents/access             {"source","access":"workspace"} or {"source","access":"restricted","readers":[ids]}: the whole list each time
 *   POST   /admin/redaction                    {"personal": true}: take personal data out of all documents; reads them all again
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
import type { AppConfig } from "../src/config";
import { AppError } from "../src/errors";
import type { KnowledgeService } from "../src/service";
import { LOCAL, type TenantContext } from "../src/tenancy/context";
import { can } from "../src/tenancy/permissions";
import { WorkspaceRegistry } from "../src/tenancy/registry";
import type { ServerConfig } from "./config";
import { EvalJobs } from "./evalJobs";
import { HttpError, send, STATUS_BY_CODE } from "./http";
import { Limiter } from "./limiter";
import { ModelQueue } from "./modelQueue";
import { routes } from "./routes";
import { matchPath, type Method, type Route, type Shared } from "./routes/route";
import { PAGE_HEADERS } from "./security";
import { openWorkspace, type Workspace } from "./workspace";

export { Limiter } from "./limiter";
export { dataLocation } from "./routes/health";

/**
 * The page, script, stylesheet and font: read once at start-up, served from memory. A fixed map, so no
 * request path ever reaches the file system.
 */
const UI_DIR = join(import.meta.dirname, "ui");
const FONT = { type: "font/woff2", cache: "public, max-age=604800" };
const UI_FILES: Record<string, { file: string; type: string; cache?: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/ui/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/ui/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/ui/fonts/atkinson-hyperlegible-next-latin.woff2": { file: "fonts/atkinson-hyperlegible-next-latin.woff2", ...FONT },
};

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
  const log = deps.log ?? ((line) => console.log(JSON.stringify(line)));
  const limiter = new Limiter(server.llmConcurrency, server.maxQueue);
  const shared: Shared = {
    server,
    limiter,
    log,
    installation: {
      evals: deps.evals ?? new EvalJobs({ evalsDir: server.evalsDir, indexDir: server.evalIndexDir }),
      outdated: deps.outdated ?? (() => false),
      checkLlm:
        deps.checkLlm ??
        (async () => {
          if (app.llm.provider !== "ollama") return true;
          try {
            return (await fetch(`${app.llm.ollama.host}/api/version`, { signal: AbortSignal.timeout(2000) })).ok;
          } catch {
            return false;
          }
        }),
    },
  };
  // One client, one workspace: the service this process was started with.
  const workspaces = new WorkspaceRegistry<Workspace>(() => openWorkspace(app, service, new ModelQueue(limiter)), { max: 1, busy: (w) => w.registerRun.active });
  const ui = Object.fromEntries(
    Object.entries(UI_FILES).map(([path, f]) => [path, { body: readFileSync(join(UI_DIR, f.file)), type: f.type, cache: f.cache ?? "no-cache" }]),
  );

  // Today's two kinds of key as roles. Whoever holds an admin key also runs the installation.
  const keys: { digest: Buffer; ctx: TenantContext }[] = [
    ...server.adminKeys.map((k) => ({ digest: digest(k.key), ctx: { ...LOCAL, userId: k.label, role: "admin" as const, operator: true } })),
    ...server.keys.map((k) => ({ digest: digest(k.key), ctx: { ...LOCAL, userId: k.label, role: "member" as const, operator: false } })),
  ];

  function authenticate(req: IncomingMessage): TenantContext | undefined {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
    if (!m) return undefined;
    const d = digest(m[1]!.trim());
    // Compare fixed-length digests in constant time, and check every key, so timing reveals nothing.
    let found: TenantContext | undefined;
    for (const k of keys) if (timingSafeEqual(k.digest, d) && !found) found = k.ctx;
    return found;
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse, url: URL, ctx: TenantContext | undefined) {
    const page = ui[url.pathname];
    if (page) {
      if (req.method !== "GET") throw wrongMethod(url.pathname, ["GET"]);
      res.writeHead(200, { "content-type": page.type, "cache-control": page.cache, ...PAGE_HEADERS });
      return res.end(page.body);
    }

    const path = url.pathname.replace(/\/+$/, "") || "/";
    const { route, params } = find(path, req.method);
    const call = { req, res, query: url.searchParams, params, shared };
    if (route.permission === "public") return workspaces.use(ctx ?? LOCAL, (workspace) => route.handle({ ...call, ctx, workspace }));
    if (!ctx) throw new HttpError(401, "UNAUTHORIZED", "Missing or invalid API key", { "www-authenticate": "Bearer" });
    if (!can(ctx, route.permission)) throw new HttpError(403, "FORBIDDEN", "Admin key required");
    return workspaces.use(ctx, (workspace) => route.handle({ ...call, ctx, workspace }));
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    const started = performance.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    const ctx = authenticate(req);
    try {
      await dispatch(req, res, url, ctx);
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
        user: ctx?.userId ?? null,
      });
    }
  };
}

const wrongMethod = (path: string, allowed: Method[]) => new HttpError(405, "METHOD_NOT_ALLOWED", `Use ${allowed.join(" or ")} for ${path}`, { allow: allowed.join(", ") });

function find(path: string, method: string | undefined): { route: Route; params: Record<string, string> } {
  const fits = routes.flatMap((route) => {
    const params = matchPath(route.path, path);
    return params ? [{ route, params }] : [];
  });
  if (!fits.length) throw new HttpError(404, "NOT_FOUND", `No route ${path}`);
  const found = fits.find((f) => f.route.method === method);
  if (!found) throw wrongMethod(path, fits.map((f) => f.route.method));
  return found;
}

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}
