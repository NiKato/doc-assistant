/** Who is in an organisation, and with which role. */
import type { Database, Tx } from "../db/database";
import { AppError } from "../errors";
import { canGrant, canInOrg, type OrgPermission, type Role, ROLES } from "./permissions";
import { type Actor, recordEvent } from "./securityLog";

/** A signed-in member who changes something about their organisation. */
export interface Manager {
  orgId: string;
  userId: string;
  actor: Actor;
}

const LAST_OWNER = "An organisation needs at least one owner. Make somebody else an owner first.";

/** Their roles now, locked until the end of the transaction. Always in the same order, so two people changing each other don't wait forever. */
async function lockRoles(tx: Tx, orgId: string, userIds: string[]): Promise<Map<string, Role>> {
  const rows = await tx.query<{ id: string; role: Role }>("SELECT user_id AS id, role FROM katodoc.memberships WHERE org_id = $1 AND user_id = ANY($2) ORDER BY user_id FOR UPDATE", [orgId, userIds]);
  return new Map(rows.map((r) => [r.id, r.role]));
}

/**
 * Runs `work` if this person may do it at this moment, whatever their role was when the request arrived. `other` is
 * somebody whose role `work` is about.
 */
export async function asManager<T>(db: Database, by: Manager, permission: OrgPermission, work: (tx: Tx, own: Role, others: Role | undefined) => Promise<T>, other?: string): Promise<T> {
  try {
    return await db.withTenant(by, async (tx) => {
      const roles = await lockRoles(tx, by.orgId, [by.userId, ...(other === undefined ? [] : [other])]);
      const own = roles.get(by.userId);
      if (!own) throw new AppError("NOT_FOUND", "No such organisation.");
      if (!canInOrg(own, permission)) throw new AppError("FORBIDDEN", "Your role doesn't include this.");
      return work(tx, own, other === undefined ? undefined : roles.get(other));
    });
  } catch (err) {
    if ((err as { code?: string }).code === "KD001") throw new AppError("CONFLICT", LAST_OWNER);
    throw err;
  }
}

export const listMembers = (db: Database, by: Manager) =>
  asManager(db, by, "members.manage", (tx) =>
    tx.query(
      `SELECT u.id, u.name, u.email, m.role, m.created_at AS "since", coalesce(u."twoFactorEnabled", false) AS "secondFactor"
       FROM katodoc.memberships m JOIN katodoc_auth."user" u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY u.name, u.id`,
      [by.orgId],
    ),
  );

/** Invites somebody sent count on the rights they had. */
const withdrawInvites = (tx: Tx, orgId: string, userId: string) =>
  tx.query("UPDATE katodoc.invites SET revoked_at = now() WHERE org_id = $1 AND invited_by = $2 AND accepted_at IS NULL AND revoked_at IS NULL", [orgId, userId]);

export const changeRole = (db: Database, by: Manager, userId: string, role: Role): Promise<void> =>
  asManager(db, by, "members.manage", async (tx, own, current) => {
    if (!current) throw new AppError("NOT_FOUND", "No such member.");
    if (!canGrant(own, current) || !canGrant(own, role)) throw new AppError("FORBIDDEN", "Only an owner can make or change an owner.");
    if (current === role) return;
    await tx.query("UPDATE katodoc.memberships SET role = $3 WHERE org_id = $1 AND user_id = $2", [by.orgId, userId, role]);
    if (ROLES.indexOf(role) > ROLES.indexOf(current)) await withdrawInvites(tx, by.orgId, userId);
    await recordEvent(tx, by.orgId, { actor: by.actor, action: `member.make_${role}`, resource: { type: "user", id: userId } });
  }, userId);

export interface Removed {
  /** Access keys this person made. They go on working, and the person may still have them. */
  keysToReview: { id: string; label: string }[];
}

async function remove(tx: Tx, by: Manager, userId: string, action: string): Promise<Removed> {
  await withdrawInvites(tx, by.orgId, userId);
  await tx.query("DELETE FROM katodoc.memberships WHERE org_id = $1 AND user_id = $2", [by.orgId, userId]);
  await recordEvent(tx, by.orgId, { actor: by.actor, action, resource: { type: "user", id: userId } });
  return {
    keysToReview: await tx.query<{ id: string; label: string }>(
      "SELECT id, label FROM katodoc.api_keys WHERE org_id = $1 AND created_by = $2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) ORDER BY label", [by.orgId, userId]),
  };
}

export const removeMember = (db: Database, by: Manager, userId: string): Promise<Removed> =>
  asManager(db, by, "members.manage", async (tx, own, current) => {
    if (!current) throw new AppError("NOT_FOUND", "No such member.");
    if (!canGrant(own, current)) throw new AppError("FORBIDDEN", "Only an owner can remove an owner.");
    const removed = await remove(tx, by, userId, "member.remove");
    // Their next request would be refused anyway. This also closes whatever they have open.
    await tx.query(`DELETE FROM katodoc_auth."session" WHERE "userId" = $1`, [userId]);
    return removed;
  }, userId);

/** Anybody may leave, whatever their role; the last owner can't. */
export const leave = (db: Database, by: Manager): Promise<Removed> => asManager(db, by, "organization.see", (tx) => remove(tx, by, by.userId, "member.leave"));
