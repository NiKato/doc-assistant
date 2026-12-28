/**
 * For whoever runs the server with several organisations. It works while the server runs, and everything it does to an
 * organisation is in that organisation's own security log.
 *   npm run organization -- --address acme --name "Acme d.o.o." --owner anna@example.com
 *     Open one and invite its first owner by email. If the invite ran out before anybody accepted it, the same command
 *     sends a new one.
 *   npm run organization -- --address acme --usage
 *     What it may use and has used.
 *   npm run organization -- --address acme --limit questions=8000 --limit documents=default
 *     Change what it may use: documents, storage_mb, questions, extractions, spend_usd. "default" is the setting in .env.
 *   npm run organization -- --address acme --keep
 *     Stop its deletion, if none of its owners can do it themselves.
 *   npm run organization -- --receipt <id>
 *     What there was in one that has been deleted.
 *   npm run organization -- --remove-second-factor anna@example.com
 *     For somebody who has lost their phone and their backup codes. First make sure, by phone or in person, that it is
 *     them who asks: afterwards their password alone lets them in.
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { loadConfig } from "../src/config";
import { type Database, openDatabase } from "../src/db/database";
import { AppError } from "../src/errors";
import { receiptOf, stopDeletion } from "../src/tenancy/lifecycle";
import { type Limited, limitDefaults, LIMITED, setLimit, usageOf } from "../src/tenancy/limits";
import { openOrganization } from "../src/tenancy/organizations";
import { recordEvent, recordForPerson } from "../src/tenancy/securityLog";
import { openAccounts } from "../server/auth/accounts";
import { type AccountsConfig, accountsConfig } from "../server/auth/config";
import { inviteMail, openMailer, secondFactorLostMail } from "../server/auth/email";

const OPERATOR = { type: "operator", id: "command line" } as const;
const NAMES: Record<Limited, string> = { documents: "documents", stored_bytes: "storage_mb", questions: "questions", extractions: "extractions", spend_micro_usd: "spend_usd" };

const { values } = (() => {
  try {
    return parseArgs({
      options: {
        address: { type: "string" }, name: { type: "string" }, owner: { type: "string" }, usage: { type: "boolean" }, limit: { type: "string", multiple: true }, keep: { type: "boolean" },
        receipt: { type: "string" }, "remove-second-factor": { type: "string" },
      },
    });
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
})();
const usage = (what: string) => new AppError("INPUT", `Usage: npm run organization -- ${what}`);

async function find(db: Database, address: string) {
  const found = (await db.find.everyOrganization()).find((o) => o.slug === address);
  if (!found) throw new AppError("NOT_FOUND", `No organisation has the address ${address}.`);
  return found;
}

async function open(db: Database, config: AccountsConfig) {
  const owner = z.email().safeParse(values.owner?.trim().toLowerCase());
  if (!values.address || !values.name?.trim() || !owner.success) throw usage('--address acme --name "Acme d.o.o." --owner anna@example.com');
  const mailer = openMailer(config.mail);
  const input = { slug: values.address, name: values.name.trim(), ownerEmail: owner.data };
  const { created } = await openOrganization(db, input, OPERATOR, async (invite, orgName) => {
    await mailer.send(inviteMail(config.publicUrl, invite, orgName)).catch((err: Error) => {
      throw new AppError("CONFIG", `The invite couldn't be sent, so nothing was changed: ${err.message}`);
    });
  });
  console.log(`${created ? "Opened" : "Already open, nobody has joined yet:"} ${config.publicUrl}/o/${input.slug}`);
  console.log("folder" in config.mail ? `The invite for ${owner.data} is in ${config.mail.folder}. It was not sent.` : `An invite went to ${owner.data}. It works for 7 days.`);
}

async function showUsage(db: Database, address: string) {
  const { orgId } = await find(db, address);
  const rows = await db.withTenant({ orgId }, async (tx) => {
    await recordEvent(tx, orgId, { actor: OPERATOR, action: "organization.look_at_usage", resource: { type: "organization", id: orgId } });
    return usageOf(tx, orgId, limitDefaults());
  });
  for (const r of rows) console.log(`${NAMES[r.what].padEnd(12)} ${String(r.used).padStart(10)} of ${r.most ?? "no limit"}${r.per === "month" ? " this month" : ""}`);
}

async function changeLimits(db: Database, address: string, changes: string[]) {
  const wanted = changes.map((c) => {
    const [, name, value] = /^([a-z_]+)=(default|\d+(?:\.\d+)?)$/.exec(c) ?? [];
    const what = LIMITED.find((l) => NAMES[l] === name);
    if (!what || (value !== "default" && Number(value) > 1e9)) throw usage(`--address acme --limit <${Object.values(NAMES).join("|")}>=<number or default>`);
    return { what, most: value === "default" ? undefined : Number(value) };
  });
  const { orgId } = await find(db, address);
  if (wanted.some((w) => w.what === "spend_micro_usd" && w.most !== undefined) && !loadConfig().pricing) {
    throw new AppError("CONFIG", "A limit for spending needs the model's prices in .env (PRICE_INPUT_PER_MTOK, PRICE_OUTPUT_PER_MTOK). Without them nothing is counted.");
  }
  for (const { what, most } of wanted) await setLimit(db, orgId, what, most, OPERATOR);
  await showUsage(db, address);
}

async function removeSecondFactor(db: Database, config: AccountsConfig, email: string) {
  const mailer = openMailer(config.mail);
  const accounts = openAccounts(config, mailer, (line) => console.error(JSON.stringify(line)));
  try {
    const id = await accounts.idOf(email.trim().toLowerCase());
    if (!id) throw new AppError("NOT_FOUND", "There is no account for this address.");
    // First: if this can't be written down, it doesn't happen.
    await recordForPerson(db, id, { action: "person.lose_second_factor", by: OPERATOR });
    await accounts.loseSecondFactor(id);
  } finally {
    await accounts.close();
  }
  console.log("Removed. They sign in with their password, and set up a new second factor before they can work as an owner or admin.");
  await mailer.send(secondFactorLostMail(email.trim().toLowerCase())).catch((err: Error) => console.error(`The email that tells them couldn't be sent: ${err.message}`));
}

try {
  const config = accountsConfig();
  const db = openDatabase(config.databaseUrl);
  try {
    await db.ready();
    if (values["remove-second-factor"]) await removeSecondFactor(db, config, values["remove-second-factor"]);
    else if (values.receipt) {
      const receipt = await receiptOf(db, values.receipt);
      if (!receipt) throw new AppError("NOT_FOUND", "There is no receipt with this id.");
      console.log(JSON.stringify(receipt, null, 2));
    } else if (values.address && values.keep) {
      await stopDeletion(db, (await find(db, values.address)).orgId, OPERATOR);
      console.log("It stays. Its members can sign in as before.");
    } else if (values.address && values.limit) await changeLimits(db, values.address, values.limit);
    else if (values.address && values.usage) await showUsage(db, values.address);
    else await open(db, config);
  } finally {
    await db.close();
  }
} catch (err) {
  const known = err instanceof AppError || String((err as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS");
  if (!known && typeof (err as { code?: unknown }).code !== "string") throw err;
  console.error(known ? (err as Error).message : `The database can't be reached: ${(err as Error).message || (err as { code: string }).code}`);
  process.exitCode = 1;
}
