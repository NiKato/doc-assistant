/**
 * For whoever runs the server with several organisations: open one and invite its first owner by email.
 *   npm run organization -- --address acme --name "Acme d.o.o." --owner anna@example.com
 * If the invite ran out before anybody accepted it, the same command sends a new one.
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { openDatabase } from "../src/db/database";
import { AppError } from "../src/errors";
import { openOrganization } from "../src/tenancy/organizations";
import { accountsConfig } from "../server/auth/config";
import { inviteMail, openMailer } from "../server/auth/email";

try {
  const { values } = parseArgs({ options: { address: { type: "string" }, name: { type: "string" }, owner: { type: "string" } } });
  const owner = z.email().safeParse(values.owner?.trim().toLowerCase());
  if (!values.address || !values.name?.trim() || !owner.success) throw new AppError("INPUT", 'Usage: npm run organization -- --address acme --name "Acme d.o.o." --owner anna@example.com');
  const config = accountsConfig();
  const mailer = openMailer(config.mail);
  const db = openDatabase(config.databaseUrl);
  try {
    await db.ready();
    const input = { slug: values.address, name: values.name.trim(), ownerEmail: owner.data };
    const { created } = await openOrganization(db, input, { type: "operator", id: "command line" }, async (invite, orgName) => {
      await mailer.send(inviteMail(config.publicUrl, invite, orgName)).catch((err: Error) => {
        throw new AppError("CONFIG", `The invite couldn't be sent, so nothing was changed: ${err.message}`);
      });
    });
    console.log(`${created ? "Opened" : "Already open, nobody has joined yet:"} ${config.publicUrl}/o/${input.slug}`);
    console.log("folder" in config.mail ? `The invite for ${owner.data} is in ${config.mail.folder}. It was not sent.` : `An invite went to ${owner.data}. It works for 7 days.`);
  } finally {
    await db.close();
  }
} catch (err) {
  const known = err instanceof AppError || String((err as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS");
  if (!known && typeof (err as { code?: unknown }).code !== "string") throw err;
  console.error(known ? (err as Error).message : `The database can't be reached: ${(err as Error).message || (err as { code: string }).code}`);
  process.exitCode = 1;
}
