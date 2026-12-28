/**
 * A route says which permission it needs; without one it doesn't compile. server/app.ts checks it before the handler
 * runs, so no handler decides for itself who may call it, and tests can go through every route there is.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TenantContext } from "../../src/tenancy/context";
import type { Permission } from "../../src/tenancy/permissions";
import type { ServerConfig } from "../config";
import type { EvalJobs } from "../evalJobs";
import { readBody, readJson } from "../http";
import type { Limiter } from "../limiter";
import type { Workspace } from "../workspace";

/** What every workspace shares. Nothing here holds a client's text. */
export interface Shared {
  server: ServerConfig;
  limiter: Limiter;
  evals: EvalJobs;
  checkLlm: () => Promise<boolean>;
  outdated: () => boolean;
  log: (line: Record<string, unknown>) => void;
}

export interface Call<Ctx = TenantContext> {
  req: IncomingMessage;
  res: ServerResponse;
  query: URLSearchParams;
  /** The parts of the path a route names with a colon. */
  params: Record<string, string>;
  ctx: Ctx;
  /** The caller's workspace, and the only one a handler can reach. */
  workspace: Workspace;
  shared: Shared;
}

export type Method = "GET" | "POST" | "DELETE";

export type Route = { method: Method; path: string } & (
  | { permission: Permission; handle: (call: Call) => unknown }
  /** Answers without a key too: `ctx` is only there if one was sent. */
  | { permission: "public"; handle: (call: Call<TenantContext | undefined>) => unknown }
);

export const jsonBody = (c: Call) => readJson(c.req, c.shared.server.maxBodyBytes);
export const bytesBody = (c: Call) => readBody(c.req, c.shared.server.maxBodyBytes);

/** The params if `path` fits the route's pattern: `/records/:id` fits `/records/abc`. */
export function matchPath(pattern: string, path: string): Record<string, string> | undefined {
  const [want, have] = [pattern.split("/"), path.split("/")];
  if (want.length !== have.length) return undefined;
  const params: Record<string, string> = {};
  for (const [i, part] of want.entries()) {
    if (part.startsWith(":") && have[i]) params[part.slice(1)] = have[i];
    else if (part !== have[i]) return undefined;
  }
  return params;
}
