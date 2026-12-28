/**
 * The server for several organisations: accounts, sign-in, members, invites and access keys. There are no pages yet,
 * and no documents or questions: those come with steps 6 and 7 of docs/RFC-MULTI-TENANCY.md.
 */
import { createServer } from "node:http";
import { openDatabase } from "../src/db/database";
import { openAccounts } from "./auth/accounts";
import { Attempts } from "./auth/attempts";
import { multiConfig } from "./auth/config";
import { openMailer } from "./auth/email";
import { createAccountsHandler } from "./auth/handler";

const log = (line: Record<string, unknown>) => console.log(JSON.stringify(line));
const config = multiConfig();
const db = openDatabase(config.databaseUrl, { log });
await db.ready();
const mailer = openMailer(config.mail);
const accounts = openAccounts(config, mailer, log);
await accounts.ready();

const clean = () => accounts.removeExpired().catch((err) => log({ level: "error", msg: "expired sessions not removed", error: String(err) }));
void clean();
setInterval(clean, 86_400_000).unref();

const server = createServer(createAccountsHandler({ db, accounts, mailer, attempts: new Attempts(), publicUrl: config.publicUrl, site: config, log }));
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code !== "EADDRINUSE") throw err;
  console.error(`Port ${config.port} is used by another program. Stop that program, or set API_PORT to another number in .env.`);
  process.exit(1);
});
server.listen(config.port, config.host, () =>
  log({ level: "info", msg: "listening", tenancy: "multi", url: `http://${config.host}:${config.port}`, publicUrl: config.publicUrl, mail: "folder" in config.mail ? "written to a folder, not sent" : config.mail.smtp.host }));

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
