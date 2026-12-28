/** Brings the database up to date with db/migrations/. Files already applied are never changed: a correction is a new file. */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { AppError } from "../errors";
import { checkedUrl } from "./connection";

const FILE = /^\d{4}_[a-z_]+\.sql$/;
/** Any fixed number: whoever holds this lock is migrating. */
const LOCK = "7203114009";

export interface Migrations {
  applied: string[];
  pending: string[];
}

/** `apply: false` only looks. Returns what was applied before and what was (or would be) new. */
export async function migrate(adminUrl: string, dir: string, { apply }: { apply: boolean }): Promise<Migrations> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort();
  const odd = names.find((n, i) => !FILE.test(n) || Number(n.slice(0, 4)) !== i + 1);
  if (odd) throw new AppError("CONFIG", `Migrations must be numbered without gaps, like 0001_roles.sql: ${odd}`);
  const files = await Promise.all(
    names.map(async (name) => {
      const sql = await readFile(join(dir, name), "utf8");
      return { name, sql, sha256: createHash("sha256").update(sql).digest("hex") };
    }),
  );

  const client = new pg.Client({ connectionString: checkedUrl(adminUrl, "DATABASE_ADMIN_URL"), connectionTimeoutMillis: 5000, application_name: "katodoc migrate" });
  client.on("error", () => undefined); // the query under way reports it
  await client.connect();
  try {
    if (apply) await client.query(`SELECT pg_advisory_lock(${LOCK})`); // a second run waits, then finds nothing to do
    const { rows: found } = await client.query<{ there: boolean }>("SELECT to_regclass('katodoc.migrations') IS NOT NULL AS there");
    const { rows: done } = found[0]!.there ? await client.query<{ name: string; sha256: string }>("SELECT name, sha256 FROM katodoc.migrations ORDER BY name") : { rows: [] };
    done.forEach((d, i) => {
      const file = files[i];
      if (file?.name !== d.name) throw new AppError("CONFLICT", `The database has ${d.name}, which this version of KatoDoc doesn't. Use the version it was made with, or a newer one.`);
      if (file.sha256 !== d.sha256) throw new AppError("CONFLICT", `${d.name} was changed after it was applied. Put it back as it was, and make the change in a new file.`);
    });
    const pending = files.slice(done.length);
    if (apply) {
      for (const { name, sql, sha256 } of pending) {
        try {
          await client.query("BEGIN");
          // Only the first file needs the administrator's own rights.
          if (name !== files[0]!.name) await client.query("SET LOCAL ROLE katodoc_owner");
          await client.query(sql);
          await client.query({ text: "INSERT INTO katodoc.migrations (name, sha256) VALUES ($1, $2)", values: [name, sha256] });
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw new AppError("CONFIG", `${name} failed and was undone; the files before it are applied. ${(err as Error).message}`, { cause: err });
        }
      }
    }
    return { applied: done.map((d) => d.name), pending: pending.map((p) => p.name) };
  } finally {
    await client.end();
  }
}
