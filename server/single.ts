/** The server for one organisation: the app as it has always been. Configuration in .env (see .env.example, "API server"). */
import { watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { loadConfig } from "../src/config";
import { AppError } from "../src/errors";
import { REPORT_FILE } from "../src/ingest/reports";
import { pruneAuditLogs } from "../src/observability/audit";
import { makePrivate } from "../src/privateFiles";
import { createService } from "../src/service";
import { storedFiles } from "../src/storage/convert";
import { openStorage } from "../src/storage/storage";
import { createApiHandler } from "./app";
import { loadServerConfig } from "./config";
import { askToReplace, codeChangedSince, findRunningCopy, stopCopy } from "./runningCopy";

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
/** Without the key to its files the app must not start: it would look empty, and people would begin again. */
async function openService() {
  try {
    const service = createService(app);
    await service.storage.ready();
    return service;
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}
const service = await openService();
const { storage } = service;
const log = (line: Record<string, unknown>) => console.log(JSON.stringify(line));
void service.checkScanner().catch((err: Error) => log({ level: "error", msg: "no new documents can be added", error: err.message }));

if (storage.encrypted) {
  const left = await storedFiles(openStorage(app, false));
  log({ level: "info", msg: "stored files are encrypted" });
  if (left.length) log({ level: "warn", msg: "unencrypted files found; the app doesn't use them. To encrypt them, stop the app and run: npm run encryption -- on", count: left.length });
} else {
  // Earlier versions wrote these so that every account on the computer could read them.
  const reports = (await storage.folder("indexing-reports").list()).filter((n) => REPORT_FILE.test(n)).map((n) => join(app.ingestReportDir, n));
  const tightened = await makePrivate([app.indexPath, app.registerPath, app.traceLogPath, ...reports]).catch((err) => {
    log({ level: "warn", msg: "file permissions can't be changed", error: String(err) });
    return [];
  });
  if (tightened.length) log({ level: "info", msg: "files can now be read by this account only", count: tightened.length });
}

try {
  const { chunks } = await service.reloadIndex();
  log({ level: "info", msg: "index loaded", chunks, path: app.indexPath, embedder: service.embedder.id });
} catch (err) {
  // Start anyway: /health reports it and /admin/reindex can build the index.
  log({ level: "warn", msg: (err as { code?: string }).code === "INDEX_MISSING" ? "no documents read yet: add some on the page, or run npm run sync" : "the index can't be used; run npm run sync", error: (err as Error).message });
}

if (serverConfig.watchIndex) {
  // `npm run sync` in another process replaces the index file atomically (write tmp, rename).
  // Reload when that happens, debounced so one save triggers one reload.
  await mkdir(dirname(app.indexPath), { recursive: true });
  const indexFile = basename(await storage.index.folder.pathOf(storage.index.name));
  let timer: NodeJS.Timeout | undefined;
  watch(dirname(app.indexPath), (_event, file) => {
    if (file !== indexFile) return;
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
  pruneAuditLogs(storage.folder("audit"), app.audit.retentionDays)
    .then((removed) => removed.length && log({ level: "info", msg: "audit files past retention deleted", removed }))
    .catch((err) => log({ level: "error", msg: "audit prune failed", error: String(err) }));
if (app.audit.retentionDays > 0) {
  void prune();
  setInterval(prune, 86_400_000).unref();
}
log({ level: "info", msg: "audit log", mode: app.audit.mode, dir: app.audit.dir, retentionDays: app.audit.retentionDays || "keep" });

// The same for saved records and RECORDS_RETENTION_DAYS.
const pruneRecords = () =>
  service
    .pruneRecords()
    .then((count) => count && log({ level: "info", msg: "saved records past retention deleted", count }))
    .catch((err) => log({ level: "error", msg: "saved records prune failed", error: String(err) }));
if (app.records.retentionDays > 0) {
  void pruneRecords();
  setInterval(pruneRecords, 86_400_000).unref();
}

// When run from the source files: have they changed since this process read them?
const startedAt = Date.now() - process.uptime() * 1000;
const outdated = () => import.meta.filename.endsWith(".ts") && codeChangedSince(startedAt, [import.meta.dirname, join(import.meta.dirname, "../src")]);

const server = createServer(createApiHandler({ service, app, server: serverConfig, log, outdated }));
// Model answers on CPU can take a minute or more; don't let Node cut long requests off.
server.requestTimeout = app.llm.ollama.timeoutMs + 30_000;
server.headersTimeout = 60_000;

const listen = () => server.listen(serverConfig.port, serverConfig.host);
let replaced = false;
server.on("error", async (err: NodeJS.ErrnoException) => {
  if (err.code !== "EADDRINUSE") throw err;
  const copy = replaced ? null : await findRunningCopy(serverConfig.port);
  if (copy && process.stdin.isTTY && process.stdout.isTTY) {
    if (await askToReplace(copy, serverConfig.port)) {
      replaced = true;
      console.log("Stopping it…");
      if (await stopCopy(copy.pid)) return void listen();
      console.error("It did not stop. Close its window, then try again.");
    } else console.log("Left it running.");
    process.exit(1);
  }
  console.error(
    copy
      ? `The app is already running on port ${serverConfig.port}. Stop it first (Ctrl+C in its window).`
      : `Port ${serverConfig.port} is used by another program. Stop that program, or set API_PORT to another number in .env.`,
  );
  process.exit(1);
});
server.on("listening", () => {
  log({
    level: "info",
    msg: "listening",
    url: `http://${serverConfig.host}:${serverConfig.port}`,
    llm: `${app.llm.provider}:${app.llm.model}`,
    llmConcurrency: serverConfig.llmConcurrency,
    keys: serverConfig.keys.map((k) => k.label),
    adminKeys: serverConfig.adminKeys.map((k) => k.label),
  });
  // For a person at a terminal, after the log lines meant for machines.
  if (process.stdout.isTTY) console.log(`\n  Ready. Open http://${serverConfig.host}:${serverConfig.port} and sign in with your key.\n  Keep this window open; Ctrl+C stops the app.\n`);
});
listen();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log({ level: "info", msg: `${signal}: finishing open requests` });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
