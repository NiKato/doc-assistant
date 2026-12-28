import { randomUUID } from "node:crypto";
import type { Database, Tx } from "../db/database";
import { AppError } from "../errors";
import type { WorkspaceRef } from "./context";

export interface SecurityEvent {
  actor: { type: "user" | "api_key" | "operator" | "system"; id: string };
  /** thing.verb, e.g. organization.create */
  action: string;
  resource?: { type: string; id: string };
  outcome?: "ok" | "refused" | "failed";
}

/** In the same transaction as what it describes: if the entry can't be written, the change doesn't happen either. */
export async function recordEvent(tx: Tx, orgId: string, e: SecurityEvent): Promise<void> {
  await tx.query("INSERT INTO katodoc.audit_logs (org_id, actor_type, actor_id, action, resource_type, resource_id, outcome) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
    orgId, e.actor.type, e.actor.id, e.action, e.resource?.type ?? null, e.resource?.id ?? null, e.outcome ?? "ok",
  ]);
}

/** A new organisation with its first owner and one workspace. */
export async function createOrganization(db: Database, input: { slug: string; name: string; ownerId: string }, actor: SecurityEvent["actor"]): Promise<WorkspaceRef> {
  const orgId = randomUUID();
  try {
    return await db.withTenant({ orgId }, async (tx) => {
      await tx.query("INSERT INTO katodoc.organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, input.slug, input.name]);
      await tx.query("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [orgId, input.ownerId]);
      const [workspace] = await tx.query<{ id: string }>("INSERT INTO katodoc.workspaces (org_id, slug, name) VALUES ($1, 'main', 'Main') RETURNING id", [orgId]);
      await recordEvent(tx, orgId, { actor, action: "organization.create", resource: { type: "organization", id: orgId } });
      return { orgId, workspaceId: workspace!.id };
    });
  } catch (err) {
    const { code, constraint } = err as { code?: string; constraint?: string };
    if (code === "23505" && constraint === "organizations_slug_key") throw new AppError("CONFLICT", `The address "${input.slug}" is taken.`);
    if (code === "23514") throw new AppError("INPUT", "The address needs 3 to 40 small letters, digits or hyphens, and the name 1 to 200 characters.");
    throw err;
  }
}
