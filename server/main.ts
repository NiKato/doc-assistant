/** `npm run serve`: the HTTP API. Configuration in .env (see .env.example, "API server"). */
import { watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname } from "node:path";
import { loadConfig } from "../src/config";
import { AppError } from "../src/errors";
import { pruneAuditLogs } from "../src/observability/audit";
import { createService } from "../src/service";
import { createApiHandler } from "./app";
import { loadServerConfig } from "./config";

/** A wrong or missing setting is for whoever starts the app to fix: say what, without a stack trace. */
function settings() {
  try {
    const app = loadConfig();
    return { app, serverConfig: loadServerConfig(app) };
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}
const { app, serverConfig } = settings();
const service = createService(app);
const log = (line: Record<string, unknown>) => console.log(JSON.stringify(line));

try {
  const { chunks } = await service.reloadIndex();
  log({ level: "info", msg: "index loaded", chunks, path: app.indexPath, embedder: service.embedder.id });
} catch (err) {
  // Start anyway: /health reports it and /admin/reindex can build the index.
  log({ level: "warn", msg: "no usable index yet; run npm run sync or POST /admin/reindex", error: (err as Error).message });
}

if (serverConfig.watchIndex) {
  // `npm run sync` in another process replaces the index file atomically (write tmp, rename).
  // Reload when that happens, debounced so one save triggers one reload.
  await mkdir(dirname(app.indexPath), { recursive: true });
  let timer: NodeJS.Timeout | undefined;
  watch(dirname(app.indexPath), (_event, file) => {
    if (file !== basename(app.indexPath)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      service
        .reloadIndex()
        .then(({ chunks, createdAt }) => log({ level: "info", msg: "index reloaded", chunks, createdAt }))
        .catch((err) => log({ level: "error", msg: "index reload failed; still serving the previous index", error: String(err) }));
    }, 500);
  });
}

// Audit retention: delete daily files past AUDIT_RETENTION_DAYS at start-up and once a day.
const prune = () =>
  pruneAuditLogs(app.audit.dir, app.audit.retentionDays)
    .then((removed) => removed.length && log({ level: "info", msg: "audit files past retention deleted", removed }))
    .catch((err) => log({ level: "error", msg: "audit prune failed", error: String(err) }));
if (app.audit.retentionDays > 0) {
  void prune();
  setInterval(prune, 86_400_000).unref();
}
log({ level: "info", msg: "audit log", mode: app.audit.mode, dir: app.audit.dir, retentionDays: app.audit.retentionDays || "keep" });

const server = createServer(createApiHandler({ service, app, server: serverConfig, log }));
// Model answers on CPU can take a minute or more; don't let Node cut long requests off.
server.requestTimeout = app.llm.ollama.timeoutMs + 30_000;
server.headersTimeout = 60_000;

server.listen(serverConfig.port, serverConfig.host, () => {
  log({
    level: "info",
    msg: "listening",
    url: `http://${serverConfig.host}:${serverConfig.port}`,
    llm: `${app.llm.provider}:${app.llm.model}`,
    llmConcurrency: serverConfig.llmConcurrency,
    keys: serverConfig.keys.map((k) => k.label),
    adminKeys: serverConfig.adminKeys.map((k) => k.label),
  });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log({ level: "info", msg: `${signal}: finishing open requests` });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
