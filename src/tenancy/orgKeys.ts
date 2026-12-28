/**
 * An organisation's data keys, in the database and wrapped by the master key. The database alone opens nothing, and
 * neither do the files alone.
 */
import { mkdir, readdir } from "node:fs/promises";
import { type DataKeys, newDataKey, openDataKeys } from "../crypto/dataKeys";
import type { KeyProvider } from "../crypto/keyProvider";
import type { Database } from "../db/database";
import { AppError } from "../errors";
import { recordEvent } from "./securityLog";

interface Row {
  version: number;
  wrapped: string;
  masterKeyId: string;
}

/**
 * `dir`: the organisation's folder. Its first key is made together with that folder. If later only one of the two is
 * there, something is missing from a backup or not connected, and going on would look like an empty organisation.
 */
export async function orgDataKeys(db: Database, orgId: string, dir: string, master: KeyProvider): Promise<DataKeys> {
  const rows = await db.withTenant({ orgId }, async (tx) => {
    // One at a time: two requests that both find nothing would each make a key, or see the other's half-done work.
    await tx.query("SELECT 1 FROM katodoc.organizations WHERE id = $1 FOR UPDATE", [orgId]);
    const found = await tx.query<Row>(`SELECT version, wrapped, provider_key_id AS "masterKeyId" FROM katodoc.org_keys WHERE org_id = $1`, [orgId]);
    const files = await filesIn(dir);
    if (found.length && !files) throw new AppError("CONFIG", `The database has this organisation's keys, but its folder ${dir} is missing. Connect the disk, or put the folder back from the backup.`);
    if (found.length) return found;
    if (files?.length) throw new AppError("CONFIG", `There are files in ${dir}, but their data keys are not in the database. Put the database back from the backup that belongs to them.`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const first = { version: 1, wrapped: await newDataKey(orgId, 1, master), masterKeyId: master.id };
    await tx.query("INSERT INTO katodoc.org_keys (org_id, version, provider, provider_key_id, wrapped) VALUES ($1, $2, $3, $4, $5)", [orgId, first.version, master.kind, first.masterKeyId, first.wrapped]);
    await recordEvent(tx, orgId, { actor: { type: "system", id: "server" }, action: "data_key.create", resource: { type: "data_key", id: "1" } });
    return [first];
  });
  return openDataKeys(orgId, rows.find((r) => r.masterKeyId !== master.id)?.masterKeyId ?? master.id, rows, "the database", master);
}

/** Undefined if there is no such folder. Hidden files are the operating system's, not ours. */
async function filesIn(dir: string): Promise<string[] | undefined> {
  try {
    return (await readdir(dir)).filter((n) => !n.startsWith("."));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}
