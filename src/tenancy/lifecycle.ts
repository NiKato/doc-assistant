/** How long an organisation's things are kept, and how it ends. */
import { rm } from "node:fs/promises";
import type { Database, Tx } from "../db/database";
import { AppError } from "../errors";
import { orgDir } from "./layout";
import { forgetHashes } from "./logReview";
import { asManager, type Manager } from "./members";
import { type Actor, recordEvent } from "./securityLog";

/** In days. Null: as the server is set, and always for the security log. */
export interface Retention {
  questions: number | null;
  records: number | null;
  securityLog: number | null;
}
/** The database holds to this too (0008_lifecycle.sql): nobody wipes their traces with a short time. */
export const SECURITY_LOG_MIN_DAYS = 90;

const RETENTION = `SELECT keep_questions_days AS questions, keep_records_days AS records, keep_security_days AS "securityLog" FROM katodoc.organizations WHERE id = $1`;
export const retentionOf = async (tx: Tx, orgId: string): Promise<Retention> => (await tx.query<Retention>(RETENTION, [orgId]))[0]!;

/** What holds is the shorter of the two: an organisation can promise its people less time than the server does, not more. 0: forever. */
export const daysKept = (own: number | null, server: number): number => (own === null ? server : server === 0 ? own : Math.min(own, server));

export const setRetention = (db: Database, by: Manager, want: Retention): Promise<void> =>
  asManager(db, by, "retention.manage", async (tx) => {
    await tx.query("UPDATE katodoc.organizations SET keep_questions_days = $2, keep_records_days = $3, keep_security_days = $4 WHERE id = $1", [by.orgId, want.questions, want.records, want.securityLog]);
    const id = Object.entries(want).map(([what, days]) => `${what}=${days ?? "default"}`).join(" ");
    await recordEvent(tx, by.orgId, { actor: by.actor, action: "organization.set_retention", resource: { type: "retention", id } });
  });

/** Entries of the security log past the organisation's own time. Returns how many. */
export const purgeLog = (db: Database, orgId: string): Promise<number> =>
  db.withTenant({ orgId }, async (tx) => Number((await tx.query<{ n: string }>("SELECT katodoc.purge_log() AS n"))[0]!.n));

export const DELETE_AFTER_DAYS = 7;

export interface Leaving {
  deletesAt: Date;
  /** Everybody who can still stop it. */
  owners: { name: string; email: string }[];
}

/** From here on nobody finds the organisation any more, and its keys and invites don't work. Nothing is deleted yet. */
export const startDeletion = (db: Database, by: Manager): Promise<Leaving> =>
  asManager(db, by, "organization.delete", async (tx) => {
    // Its lookups only find active ones, so this one line ends every access.
    const [row] = await tx.query<{ deletesAt: Date }>(`UPDATE katodoc.organizations SET status = 'deleting' WHERE id = $1 AND status = 'active' RETURNING deleting_since + interval '${DELETE_AFTER_DAYS} days' AS "deletesAt"`, [by.orgId]);
    if (!row) throw new AppError("NOT_FOUND", "No such organisation.");
    await recordEvent(tx, by.orgId, { actor: by.actor, action: "organization.start_deletion", resource: { type: "organization", id: by.orgId } });
    return { ...row, owners: await ownersOf(tx, by.orgId) };
  });

const ownersOf = (tx: Tx, orgId: string) =>
  tx.query<{ name: string; email: string }>(`SELECT u.name, u.email FROM katodoc.memberships m JOIN katodoc_auth."user" u ON u.id = m.user_id WHERE m.org_id = $1 AND m.role = 'owner' ORDER BY u.id`, [orgId]);

/** Everything is as it was. By an owner, or by the operator if none of them can. */
export async function stopDeletion(db: Database, orgId: string, by: Manager | Actor): Promise<void> {
  const keep = async (tx: Tx, actor: Actor) => {
    const [row] = await tx.query("UPDATE katodoc.organizations SET status = 'active' WHERE id = $1 AND status = 'deleting' RETURNING id", [orgId]);
    if (!row) throw new AppError("CONFLICT", "This organisation is not about to be deleted.");
    await recordEvent(tx, orgId, { actor, action: "organization.stop_deletion", resource: { type: "organization", id: orgId } });
  };
  try {
    await ("userId" in by ? asManager(db, by, "organization.delete", (tx) => keep(tx, by.actor)) : db.withTenant({ orgId }, (tx) => keep(tx, by)));
  } catch (err) {
    if ((err as { code?: string }).code === "KD003") throw new AppError("CONFLICT", "The seven days are over. The organisation is being deleted.");
    throw err;
  }
}

export interface Receipt {
  orgId: string;
  requestedAt: Date;
  deletedAt: Date;
  workspaces: number;
  documents: number;
  /** All versions that were uploaded. */
  bytes: number;
  members: number;
  /** Of those, the ones in no other organisation: their accounts are gone too. */
  accounts: number;
  logEntries: number;
}

const RECEIPT = `org_id AS "orgId", requested_at AS "requestedAt", deleted_at AS "deletedAt", workspaces::int, documents::int, bytes::float8, members::int, accounts::int, log_entries::int AS "logEntries"`;

export const receiptOf = async (db: Database, orgId: string): Promise<Receipt | undefined> =>
  (await db.withTenant({ orgId }, (tx) => tx.query<Receipt>(`SELECT ${RECEIPT} FROM katodoc.deletion_receipts WHERE org_id = $1`, [orgId])))[0];

/**
 * Deletes the organisation if its seven days are over; undefined if not. Files first: if this stops halfway, the
 * organisation is still in the database and the next try goes on. The other way round, files would be left that
 * nobody knows of. Nothing of it may be open in this server any more.
 */
export async function finishDeletion(db: Database, root: string, orgId: string): Promise<{ receipt: Receipt; owners: Leaving["owners"] } | undefined> {
  const owners = await db.withTenant({ orgId }, async (tx) => {
    // Waits for an owner who is stopping it at this moment. Afterwards the database refuses to stop it.
    const [due] = await tx.query<{ due: boolean }>(`SELECT status = 'deleting' AND deleting_since <= clock_timestamp() - interval '${DELETE_AFTER_DAYS} days' AS due FROM katodoc.organizations WHERE id = $1 FOR UPDATE`, [orgId]);
    return due?.due ? ownersOf(tx, orgId) : undefined;
  });
  if (!owners) return undefined;
  await rm(orgDir(root, orgId), { recursive: true, force: true });
  const [receipt] = await db.withTenant({ orgId }, (tx) => tx.query<Receipt>(`SELECT ${RECEIPT} FROM katodoc.purge_organization()`));
  await forgetHashes(root, orgId);
  return { receipt: receipt!, owners };
}
