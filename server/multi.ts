/**
 * The server for several organisations: accounts, members, invites and access keys, and for each workspace its own
 * documents, questions, register and records. The page is the same as for one organisation, plus accounts (server/pages.ts).
 */
import { createServer } from "node:http";
import { fileKeyProvider } from "../src/crypto/keyProvider";
import { openDatabase } from "../src/db/database";
import { createScanner } from "../src/ingest/scan";
import { createEmbedder, createLlm } from "../src/service";
import { openAccounts } from "./auth/accounts";
import { Attempts } from "./auth/attempts";
import { multiConfig } from "./auth/config";
import { openMailer } from "./auth/email";
import { createAccountsHandler } from "./auth/handler";
import { Limiter } from "./limiter";
import { openExports } from "../src/tenancy/exports";
import { recordForPerson } from "../src/tenancy/securityLog";
import { EVERY_MS, openHousekeeping } from "./housekeeping";
import { modelCheck } from "./routes/health";
import { openWorkspaces, workspacesConfig } from "./workspaces";

const log = (line: Record<string, unknown>) => console.log(JSON.stringify(line));
const config = multiConfig();
const work = workspacesConfig();
const master = await fileKeyProvider(work.masterKeyFile);
const [embedder, llm] = [createEmbedder(work.app.embeddings), createLlm(work.app)];
void createScanner(work.app.scan).check().catch((err: Error) => log({ level: "error", msg: "no new documents can be added", error: err.message }));
const db = openDatabase(config.databaseUrl, { log });
await db.ready();
await db.claim(() => {
  log({ level: "error", msg: "another server has taken over the database while the connection was lost: stopping" });
  process.exit(1);
});
const mailer = openMailer(config.mail);
const accounts = openAccounts(config, mailer, log, (userId) =>
  recordForPerson(db, userId, { action: "person.reset_password" }).catch((err) => log({ level: "error", msg: "not in the security log", error: String(err) })));
await accounts.ready();

const limiter = new Limiter(work.limits.llmConcurrency, work.limits.maxQueue);
const workspaces = openWorkspaces({ config: work, db, master, embedder, llm, limiter, log });
const exports = openExports({ db, root: work.root, master, workspaces, log });
const housekeeping = openHousekeeping({ db, root: work.root, app: work.app, workspaces, exports, mailer, removeExpired: accounts.removeExpired, log });
void housekeeping.run();
setInterval(() => void housekeeping.run(), EVERY_MS).unref();
const server = createServer(
  createAccountsHandler({
    db, accounts, mailer, attempts: new Attempts(), publicUrl: config.publicUrl, site: config, log,
    root: work.root, workspaces, exports, orgLimits: work.orgLimits, serverKeeps: { questions: work.app.audit.retentionDays, records: work.app.records.retentionDays },
    shared: { server: work.limits, limiter, log, checkLlm: modelCheck(work.app) },
  }),
);
server.requestTimeout = 120_000; // for a request to arrive in full, uploads included; answers may take longer
server.headersTimeout = 15_000;
server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code !== "EADDRINUSE") throw err;
  console.error(`Port ${config.port} is used by another program. Stop that program, or set API_PORT to another number in .env.`);
  process.exit(1);
});
server.listen(config.port, config.host, () =>
  log({ level: "info", msg: "listening", tenancy: "multi", url: `http://${config.host}:${config.port}`, publicUrl: config.publicUrl, mail: "folder" in config.mail ? "written to a folder, not sent" : config.mail.smtp.host,
    llm: `${work.app.llm.provider}:${llm.model}`, embedder: embedder.id, workspaces: work.root }));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log({ level: "info", msg: `${signal}: finishing open requests` });
    server.close(async () => {
      await Promise.all([db.close(), accounts.close()]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
