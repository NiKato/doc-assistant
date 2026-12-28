import type { AppConfig } from "../../src/config";
import { describeKinds } from "../../src/extraction/schemas";
import type { TenantContext } from "../../src/tenancy/context";
import { can } from "../../src/tenancy/permissions";
import { send } from "../http";
import { type Call, installation, type Route } from "./route";

export const healthRoutes: Route[] = [{ method: "GET", path: "/health", permission: "public", handle: health }];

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

async function health({ res, ctx, workspace: { app, service }, shared }: Call<TenantContext | undefined>) {
  const { checkLlm, outdated } = installation({ shared });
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
  const admin = ctx !== undefined && can(ctx, "documents.manage");
  const body = ctx
    ? {
        status: ok ? "ok" : "degraded",
        index,
        llm: { ok: llmOk, provider: app.llm.provider, model: app.llm.model },
        queue: shared.limiter.stats,
        encrypted: service.storage.encrypted,
        audit: { mode: service.audit.mode, writeErrors: service.audit.writeErrors },
        role: admin ? "admin" : "user",
        extractionKinds: describeKinds().map((k) => k.kind),
        dataLocation: dataLocation(app),
        samples: await service.samples(),
        outdated: admin && outdated(),
      }
    : { status: ok ? "ok" : "degraded" };
  return send(res, ok ? 200 : 503, body);
}
