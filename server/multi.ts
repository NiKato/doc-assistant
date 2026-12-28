/**
 * The server for several organisations: accounts, members, invites and access keys, and for each workspace its own
 * documents, questions, register and records. An API only: the pages are phase 3 of docs/RFC-MULTI-TENANCY.md.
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
import { openWorkspaces, retention, workspacesConfig } from "./workspaces";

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
const accounts = openAccounts(config, mailer, log);
await accounts.ready();

const clean = () => accounts.removeExpired().catch((err) => log({ level: "error", msg: "expired sessions not removed", error: String(err) }));
void clean();
setInterval(clean, 86_400_000).unref();

const limiter = new Limiter(work.limits.llmConcurrency, work.limits.maxQueue);
const workspaces = openWorkspaces({ config: work, db, master, embedder, llm, limiter, log });
const server = createServer(
  createAccountsHandler({
    db, accounts, mailer, attempts: new Attempts(), publicUrl: config.publicUrl, site: config, log,
    workspaces, shared: { server: work.limits, limiter, log }, onUse: retention(log),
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
