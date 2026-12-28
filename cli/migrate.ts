/**
 * Create or update the database for several organisations. A single install doesn't need one.
 *   npm run migrate               show what would be applied
 *   npm run migrate -- --apply    apply it
 * Needs DATABASE_ADMIN_URL: a login that may create roles. The server never uses it. If DATABASE_URL is set too, its
 * login is checked for rights it must not have. Setup: docs/DEPLOYMENT.md, "Database".
 */
import { join } from "node:path";
import { databaseUrls } from "../src/config";
import { openDatabase } from "../src/db/database";
import { migrate } from "../src/db/migrate";
import { AppError } from "../src/errors";

const apply = process.argv.includes("--apply");
try {
  const { url, adminUrl } = databaseUrls();
  if (!adminUrl) throw new AppError("CONFIG", 'Set DATABASE_ADMIN_URL first (docs/DEPLOYMENT.md, "Database").');
  const { applied, pending } = await migrate(adminUrl, join(import.meta.dirname, "../db/migrations"), { apply });
  const list = pending.map((n) => `  ${n}`).join("\n");
  if (!pending.length) console.log(`Up to date: ${applied.length} migrations.`);
  else if (apply) console.log(`Applied:\n${list}`);
  else console.log(`Not applied yet:\n${list}\nTo apply: npm run migrate -- --apply`);
  if (url && (apply || !pending.length)) {
    const db = openDatabase(url);
    await db.ready().finally(() => db.close());
    console.log("The server's login (DATABASE_URL) has the right rights, and no more.");
  }
} catch (err) {
  const known = err instanceof AppError;
  // What pg says names a host, role or database, never the password.
  if (!known && typeof (err as { code?: unknown }).code !== "string") throw err;
  console.error(known ? err.message : `The database can't be reached: ${(err as Error).message || (err as { code: string }).code}`);
  process.exitCode = 1;
}
