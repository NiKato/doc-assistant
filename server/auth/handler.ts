/**
 * The server for several organisations. In this order, for every request: headers and https, does it come from our own
 * page, who is it (401), which organisation (404 if it isn't theirs, as if it didn't exist), may they (403).
 *
 * Documents and questions are the routes of server/routes/, under /o/<organisation>/w/<workspace>. With an access key
 * the short addresses work too (POST /ask): the key says which workspace. Only the address or the key ever do; an id
 * in a body, a header or a query is not read.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FoundKey } from "../../src/db/database";
import { AppError } from "../../src/errors";
import type { TenantContext } from "../../src/tenancy/context";
import { can, canInOrg, isOperatorOnly, needsSecondFactor, type Role } from "../../src/tenancy/permissions";
import { hashToken } from "../../src/tenancy/tokens";
import { HttpError, LargeFile, readJson, send, STATUS_BY_CODE } from "../http";
import { routes } from "../routes";
import { matchPath, type Method, type Route, type Shared } from "../routes/route";
import { clientIp, sameOrigin, secure, type Site } from "../security";
import { multiPages, sendPage } from "../pages";
import { forClient } from "../workspaces";
import type { Person } from "./accounts";
import { type AuthRoute, authRoutes, type Deps, type Membership, type Request } from "./routes";

const MAX_BODY = 16 * 1024;
const HOUR = 3_600_000;

export type WorkspaceRoute = Exclude<Route, { permission: "public" }>;
/** Every route of the app but /health, which this server answers itself, and what belongs to an installation. */
export const workspaceRoutes = routes.filter((r): r is WorkspaceRoute => r.permission !== "public" && !isOperatorOnly(r.permission));

type Target = { method: Method; path: string } & ({ account: AuthRoute } | { work: WorkspaceRoute; at: "address" | "key" });
const targets: readonly Target[] = [
  ...authRoutes.map((account) => ({ method: account.method, path: account.path, account })),
  ...workspaceRoutes.flatMap((work): Target[] => [
    { method: work.method, path: `/o/:org/w/:workspace${work.path}`, work, at: "address" },
    { method: work.method, path: work.path, work, at: "key" },
  ]),
];

export interface HandlerDeps extends Deps {
  site: Site;
  shared: Shared;
}

export function createAccountsHandler(deps: HandlerDeps) {
  const { db, accounts, attempts, site, log, workspaces, shared } = deps;
  const pages = multiPages();
  /** When each key's "last used" was written, so that it is written once an hour and not at every request. */
  const keyNoted = new Map<string, number>();

  async function findKey(header: string): Promise<FoundKey> {
    const m = /^Bearer\s+(\S{1,200})$/i.exec(header);
    const key = m && (await db.find.apiKey(hashToken(m[1]!)));
    if (!key) throw new HttpError(401, "UNAUTHORIZED", "This access key isn't valid.", { "www-authenticate": "Bearer" });
    if ((keyNoted.get(key.keyId) ?? 0) < Date.now() - HOUR) {
      await db.withTenant(key, (tx) => tx.query("UPDATE katodoc.api_keys SET last_used_at = now() WHERE id = $1", [key.keyId]));
      if (keyNoted.size > 10_000) keyNoted.clear();
      keyNoted.set(key.keyId, Date.now());
    }
    return key;
  }

  const notFound = (what: string) => new HttpError(404, "NOT_FOUND", `No such ${what}, or it isn't yours.`);
  const forbidden = () => new HttpError(403, "FORBIDDEN", "Your role doesn't include this.");
  function requireSecondFactor(role: Role, person: Person) {
    if (needsSecondFactor(role) && !person.secondFactor) throw new HttpError(403, "SECOND_FACTOR_NEEDED", "Owners and admins need a second factor. Set it up first.");
  }

  async function membership(person: Person, slug: string, r: Request): Promise<Membership> {
    const found = (await db.find.organizations(person.id)).find((o) => o.slug === slug);
    if (!found) throw notFound("organisation");
    requireSecondFactor(found.role, person);
    return { ...found, userId: person.id, actor: { type: "user", id: person.id, from: r.from } };
  }

  async function workspace(person: Person | undefined, key: FoundKey | undefined, org: string, slug: string): Promise<TenantContext> {
    if (key) {
      const [own] = await db.withTenant(key, (tx) =>
        tx.query("SELECT 1 FROM katodoc.workspaces w JOIN katodoc.organizations o ON o.id = w.org_id WHERE w.id = $1 AND w.slug = $2 AND o.slug = $3", [key.workspaceId, slug, org]));
      if (!own) throw notFound("workspace");
      return keyContext(key);
    }
    const found = await db.find.workspace(person!.id, org, slug);
    if (!found) throw notFound("workspace");
    requireSecondFactor(found.role, person!);
    return { ...found, userId: person!.id, operator: false };
  }

  /** With a key, cookies don't count: a request is one or the other. */
  async function identify(r: Request, req: IncomingMessage, seen: (who: string) => void): Promise<{ person?: Person; key?: FoundKey }> {
    const header = req.headers.authorization;
    if (header !== undefined) {
      const key = await findKey(header);
      seen(`key:${key.keyId}`);
      attempts.take("requests", `key:${key.keyId}`);
      return { key };
    }
    sameOrigin(req, site);
    const found = await accounts.who(r.caller);
    if (!found) return {};
    r.setCookies(found.cookies);
    seen(found.person.id);
    attempts.take("requests", found.person.id);
    return { person: found.person };
  }

  async function work({ work: route, at }: Extract<Target, { work: WorkspaceRoute }>, r: Request, req: IncomingMessage, res: ServerResponse, seen: (who: string) => void): Promise<unknown> {
    if (at === "key" && req.headers.authorization === undefined) {
      throw new HttpError(401, "UNAUTHORIZED", "This address needs an access key. Signed in, use /o/<organisation>/w/<workspace> before it.", { "www-authenticate": "Bearer" });
    }
    const { person, key } = await identify(r, req, seen);
    if (!person && !key) throw new HttpError(401, "UNAUTHORIZED", "Sign in first.");
    const ctx: TenantContext = { ...(at === "key" ? keyContext(key!) : await workspace(person, key, r.params["org"]!, r.params["workspace"]!)), from: r.from };
    if (!can(ctx, route.permission)) throw forbidden();
    const { org: _, workspace: __, ...params } = r.params;
    attempts.take("organizationRequests", ctx.orgId);
    return workspaces.use(ctx, (open) => route.handle({ req, res, query: r.query, params, ctx, workspace: open, shared }));
  }

  async function dispatch(route: AuthRoute, r: Request, req: IncomingMessage, seen: (who: string) => void): Promise<unknown> {
    const { person, key } = await identify(r, req, seen);
    if (route.for === "anyone") {
      if (key) throw forbidden();
      return route.handle({ ...r, person }, deps);
    }
    if (!person && !key) throw new HttpError(401, "UNAUTHORIZED", "Sign in first.");
    if (route.for === "person or key") return route.handle({ ...r, ...(person ? { person } : { key: key! }) }, deps);
    if (route.for === "workspace") {
      const ctx = await workspace(person, key, r.params["org"]!, r.params["workspace"]!);
      if (!can(ctx, route.permission)) throw forbidden();
      return route.handle({ ...r, ctx }, deps);
    }
    if (!person) throw new HttpError(403, "FORBIDDEN", "An access key can't do this. Sign in.");
    if (route.for === "person") return route.handle({ ...r, person }, deps);
    const org = await membership(person, r.params["org"]!, r);
    if (!canInOrg(org.role, route.permission)) throw forbidden();
    attempts.take("organizationRequests", org.orgId);
    return route.handle({ ...r, person, org }, deps);
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    const started = performance.now();
    const requestId = randomUUID();
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const cookies: string[] = [];
    let who: string | null = null;
    try {
      if (path === "/health" && req.method === "GET") {
        // For the container's own check, which doesn't come through the proxy. Says nothing else.
        const ok = await db.find.organizations("").then(() => true, () => false);
        return send(res, ok ? 200 : 503, { status: ok ? "ok" : "degraded" });
      }
      secure(req, res, site);
      const page = pages[path];
      if (page) {
        if (req.method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED", `Use GET for ${path}`, { allow: "GET" });
        return sendPage(res, page);
      }
      const { target, params } = find(path, req.method);
      const ip = clientIp(req, site);
      const userAgent = req.headers["user-agent"];
      const { origin, cookie } = req.headers;
      const r: Request = {
        caller: { ip, ...(userAgent && { userAgent }), ...(origin && { origin }), ...(cookie && { cookie }) },
        from: { ip, requestId, ...(userAgent && { userAgent }) },
        params,
        query: new URL(req.url!, "http://localhost").searchParams,
        setCookies: (more) => {
          cookies.push(...more);
          if (cookies.length) res.setHeader("set-cookie", cookies);
        },
        async body(schema) {
          // A form on another website can't send this type without asking first.
          if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "NOT_JSON", "Send application/json.");
          const parsed = schema.safeParse(await readJson(req, MAX_BODY));
          if (!parsed.success) throw new HttpError(400, "INPUT", parsed.error.issues.map((i) => [i.path.join("."), i.message].filter(Boolean).join(": ")).join("; "));
          return parsed.data;
        },
      };
      const seen = (w: string) => (who = w);
      if ("work" in target) await work(target, r, req, res, seen); // these write their own answer
      else {
        const answer = await dispatch(target.account, r, req, seen);
        if (answer instanceof LargeFile) await answer.send(res);
        else send(res, 200, answer);
      }
    } catch (err) {
      if (err instanceof HttpError) send(res, err.status, { status: "error", code: err.code, message: err.message }, err.headers);
      else if (err instanceof AppError && STATUS_BY_CODE[err.code]) {
        const message = forClient(err);
        if (message !== err.message) log({ level: "error", requestId, path, code: err.code, error: err.message });
        send(res, STATUS_BY_CODE[err.code]!, { status: "error", code: err.code, message });
      } else {
        log({ level: "error", requestId, path, error: String(err) });
        send(res, 500, { status: "error", code: "INTERNAL", message: "Internal error" });
      }
    } finally {
      // Who, what, outcome, time. Never a body, an email address or a token.
      log({ at: new Date().toISOString(), requestId, method: req.method, path, status: res.statusCode, ms: Math.round(performance.now() - started), user: who });
    }
  };
}

const keyContext = (key: FoundKey): TenantContext => ({ orgId: key.orgId, workspaceId: key.workspaceId, userId: `key:${key.keyId}`, role: key.role, operator: false });

function find(path: string, method: string | undefined): { target: Target; params: Record<string, string> } {
  const fits = targets.flatMap((target) => {
    const params = matchPath(target.path, path);
    return params ? [{ target, params }] : [];
  });
  if (!fits.length) throw new HttpError(404, "NOT_FOUND", `No route ${path}`);
  const found = fits.find((f) => f.target.method === method);
  if (!found) {
    const allowed = fits.map((f) => f.target.method);
    throw new HttpError(405, "METHOD_NOT_ALLOWED", `Use ${allowed.join(" or ")} for ${path}`, { allow: allowed.join(", ") });
  }
  return found;
}
