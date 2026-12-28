import { randomUUID } from "node:crypto";
import type { Database, Tx } from "../db/database";
import { AppError } from "../errors";
import type { WorkspaceRef } from "./context";
import { addInvite, type NewInvite } from "./invites";
import { type Actor, recordEvent } from "./securityLog";

/** An organisation with its workspace "main". `rest` belongs to the same transaction: all of it happens, or nothing. */
async function create<T>(db: Database, input: { slug: string; name: string }, actor: Actor, rest: (tx: Tx, ref: WorkspaceRef) => Promise<T>): Promise<T> {
  const orgId = randomUUID();
  try {
    return await db.withTenant({ orgId }, async (tx) => {
      await tx.query("INSERT INTO katodoc.organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, input.slug, input.name]);
      const [workspace] = await tx.query<{ id: string }>("INSERT INTO katodoc.workspaces (org_id, slug, name) VALUES ($1, 'main', 'Main') RETURNING id", [orgId]);
      await recordEvent(tx, orgId, { actor, action: "organization.create", resource: { type: "organization", id: orgId } });
      return rest(tx, { orgId, workspaceId: workspace!.id });
    });
  } catch (err) {
    const { code, constraint } = err as { code?: string; constraint?: string };
    if (code === "23505" && constraint === "organizations_slug_key") throw new AppError("CONFLICT", `The address "${input.slug}" is taken.`);
    if (code === "23514" && constraint?.startsWith("organizations_")) throw new AppError("INPUT", "The address needs 3 to 40 small letters, digits or hyphens, and the name 1 to 200 characters.");
    throw err;
  }
}

/** A new organisation whose first owner already has an account. */
export const createOrganization = (db: Database, input: { slug: string; name: string; ownerId: string }, actor: Actor): Promise<WorkspaceRef> =>
  create(db, input, actor, async (tx, ref) => {
    await tx.query("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [ref.orgId, input.ownerId]);
    return ref;
  });

/**
 * A new organisation, and an invite for its first owner. `deliver` sends it; if that fails, nothing is created.
 * If the organisation is there but nobody has joined it, only the invite is made again.
 */
export async function openOrganization(
  db: Database,
  input: { slug: string; name: string; ownerEmail: string },
  actor: Actor,
  deliver: (invite: NewInvite, orgName: string) => Promise<void>,
): Promise<{ created: boolean }> {
  const inviteOwner = async (tx: Tx, orgId: string, orgName: string) => deliver(await addInvite(tx, orgId, { email: input.ownerEmail, role: "owner" }, actor), orgName);
  const unclaimed = await db.find.unclaimed(input.slug);
  if (unclaimed) await db.withTenant(unclaimed, (tx) => inviteOwner(tx, unclaimed.orgId, unclaimed.name));
  else await create(db, input, actor, (tx, { orgId }) => inviteOwner(tx, orgId, input.name));
  return { created: !unclaimed };
}

/** The workspaces this person may open: the same rule as katodoc.find_workspace, which decides at every request. */
export const workspacesFor = (db: Database, ref: { orgId: string }, userId: string): Promise<{ address: string; name: string }[]> =>
  db.withTenant(ref, (tx) =>
    tx.query(
      `SELECT w.slug AS address, w.name FROM katodoc.workspaces w JOIN katodoc.memberships m ON m.org_id = w.org_id AND m.user_id = $2
       WHERE w.org_id = $1 AND (w.access = 'organization' OR m.role IN ('owner', 'admin')
         OR EXISTS (SELECT FROM katodoc.workspace_members x WHERE x.org_id = w.org_id AND x.workspace_id = w.id AND x.user_id = $2))
       ORDER BY w.name, w.id`,
      [ref.orgId, userId],
    ));
