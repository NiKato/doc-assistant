import type { AppConfig } from "../../src/config";
import { describeKinds } from "../../src/extraction/schemas";
import type { KnowledgeService } from "../../src/service";
import type { TenantContext } from "../../src/tenancy/context";
import { can } from "../../src/tenancy/permissions";
import { send } from "../http";
import { type Call, installation, type Route } from "./route";

export const healthRoutes: Route[] = [
  { method: "GET", path: "/health", permission: "public", handle: health },
  { method: "GET", path: "/status", permission: "read", handle: status },
];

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

/** A cloud provider isn't asked: there is no free way to. */
export const modelCheck = (app: AppConfig) => async (): Promise<boolean> => {
  if (app.llm.provider !== "ollama") return true;
  try {
    return (await fetch(`${app.llm.ollama.host}/api/version`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
};

/** What the page has to know about a workspace before it can offer anything. Nothing in it is about the server's own folders or settings. */
async function about({ ctx, workspace: { app, service }, shared }: Pick<Call, "ctx" | "workspace" | "shared">) {
  const [index, llmOk, samples] = await Promise.all([indexOf(service, ctx), shared.checkLlm(), service.samples()]);
  const manages = can(ctx, "documents.manage");
  return {
    status: index.ok && llmOk ? "ok" : "degraded",
    index,
    llm: { ok: llmOk, provider: app.llm.provider, model: app.llm.model },
    encrypted: service.storage.encrypted,
    role: manages ? "admin" : "user",
    extractionKinds: describeKinds().map((k) => k.kind),
    dataLocation: dataLocation(app),
    // "available" means that there is no document at all, and only those who manage them can load any.
    samples: samples?.state === "available" && !manages ? null : samples,
    ...(await service.protection()),
  };
}

async function indexOf(service: KnowledgeService, who?: TenantContext) {
  try {
    await service.getRetriever();
    return { ok: true as const, embedder: service.embedder.id, documents: await service.documentCount(who) };
  } catch (err) {
    // Nothing indexed yet, as opposed to an index that is damaged or was made with another model.
    return { ok: false as const, error: (err as Error).message, missing: (err as { code?: string }).code === "INDEX_MISSING" };
  }
}

async function status(c: Call) {
  const now = await about(c);
  if (c.shared.installation || now.index.ok) return send(c.res, 200, now);
  // One organisation of several: what is wrong with the files is for whoever runs the server.
  c.shared.log({ level: "error", msg: "index", workspace: c.ctx.workspaceId, error: now.index.error });
  return send(c.res, 200, { ...now, index: { ok: false, missing: now.index.missing } });
}

async function health({ res, ctx, workspace, shared }: Call<TenantContext | undefined>) {
  const { outdated } = installation({ shared });
  const { service } = workspace;
  if (!ctx) {
    const ok = (await indexOf(service)).ok && (await shared.checkLlm());
    return send(res, ok ? 200 : 503, { status: ok ? "ok" : "degraded" });
  }
  const now = await about({ ctx, workspace, shared });
  return send(res, now.status === "ok" ? 200 : 503, {
    ...now,
    queue: shared.limiter.stats,
    audit: { mode: service.audit.mode, writeErrors: service.audit.writeErrors },
    outdated: now.role === "admin" && outdated(),
  });
}
