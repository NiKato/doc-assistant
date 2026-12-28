/** Invites: for one email address, one use, seven days. */
import type { Database, Tx } from "../db/database";
import { AppError } from "../errors";
import { asManager, type Manager } from "./members";
import { canGrant, type Role } from "./permissions";
import { type Actor, recordEvent } from "./securityLog";
import { hashToken, newToken } from "./tokens";

const DAYS = 7;

export interface NewInvite {
  id: string;
  /** Only here, for the email. The database has its hash. */
  token: string;
  email: string;
  role: Role;
  expiresAt: Date;
}

export async function addInvite(tx: Tx, orgId: string, { email, role }: { email: string; role: Role }, actor: Actor): Promise<NewInvite> {
  const { token, hash } = newToken();
  // A newer invite replaces the one before it, also when the role was a mistake.
  await tx.query("UPDATE katodoc.invites SET revoked_at = now() WHERE org_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL", [orgId, email]);
  const [row] = await tx.query<{ id: string; expiresAt: Date }>(
    `INSERT INTO katodoc.invites (org_id, email, role, token_hash, invited_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) RETURNING id, expires_at AS "expiresAt"`,
    [orgId, email, role, hash, actor.id, DAYS],
  );
  await recordEvent(tx, orgId, { actor, action: "invite.create", resource: { type: "invite", id: row!.id } });
  return { ...row!, token, email, role };
}

export const invite = (db: Database, by: Manager, who: { email: string; role: Role }): Promise<NewInvite> =>
  asManager(db, by, "members.manage", async (tx, own) => {
    if (!canGrant(own, who.role)) throw new AppError("FORBIDDEN", "Only an owner can invite another owner.");
    const [member] = await tx.query(`SELECT 1 FROM katodoc.memberships m JOIN katodoc_auth."user" u ON u.id = m.user_id WHERE m.org_id = $1 AND u.email = $2`, [by.orgId, who.email]);
    if (member) throw new AppError("CONFLICT", "This person is already a member. Change their role instead.");
    return addInvite(tx, by.orgId, who, by.actor);
  });

export const openInvites = (db: Database, by: Manager) =>
  asManager(db, by, "members.manage", (tx) =>
    tx.query(
      `SELECT id, email, role, created_at AS "createdAt", expires_at AS "expiresAt" FROM katodoc.invites
       WHERE org_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC`,
      [by.orgId],
    ),
  );

export const revokeInvite = (db: Database, by: Manager, id: string): Promise<void> =>
  asManager(db, by, "members.manage", async (tx) => {
    const done = await tx.query("UPDATE katodoc.invites SET revoked_at = now() WHERE org_id = $1 AND id::text = $2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id", [by.orgId, id]);
    if (!done.length) throw new AppError("NOT_FOUND", "No open invite with this id.");
    await recordEvent(tx, by.orgId, { actor: by.actor, action: "invite.revoke", resource: { type: "invite", id } });
  });

/** The same answer for a wrong, used, withdrawn and expired one. */
export async function findInvite(db: Database, token: string) {
  const found = await db.find.invite(hashToken(token));
  if (!found) throw new AppError("NOT_FOUND", "This invite can't be used any more. Ask for a new one.");
  return found;
}

/** `person` must be signed in, or have an account made with this very invite. */
export async function acceptInvite(db: Database, token: string, person: { id: string; email: string }, from: Actor["from"]): Promise<{ orgId: string; role: Role }> {
  const found = await findInvite(db, token);
  if (found.email !== person.email) throw new AppError("FORBIDDEN", "This invite is for another email address. Sign out, then open the link again.");
  return db.withTenant(found, async (tx) => {
    // Checked again here: two requests with the same invite, or one withdrawn since.
    const [taken] = await tx.query<{ role: Role }>(
      "UPDATE katodoc.invites SET accepted_at = now() WHERE org_id = $1 AND id = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING role",
      [found.orgId, found.inviteId],
    );
    if (!taken) throw new AppError("NOT_FOUND", "This invite can't be used any more. Ask for a new one.");
    const [joined] = await tx.query("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING user_id", [found.orgId, person.id, taken.role]);
    if (!joined) throw new AppError("CONFLICT", "You are already a member of this organisation.");
    const actor: Actor = { type: "user", id: person.id, ...(from && { from }) };
    await recordEvent(tx, found.orgId, { actor, action: "invite.accept", resource: { type: "invite", id: found.inviteId } });
    return { orgId: found.orgId, role: taken.role };
  });
}
