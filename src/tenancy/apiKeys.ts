/** Access keys for programs. A key works in one workspace, with one role, and can't manage people or other keys. */
import type { Database } from "../db/database";
import { AppError } from "../errors";
import { asManager, type Manager } from "./members";
import type { Role } from "./permissions";
import { recordEvent } from "./securityLog";
import { newToken } from "./tokens";

export type KeyRole = Exclude<Role, "owner">;

/** The start says what it is, so that programs searching code for leaked keys can find it. */
export const KEY_PREFIX = "katodoc_";

export const createKey = (db: Database, by: Manager, input: { label: string; role: KeyRole; workspace: string; days: number }): Promise<{ id: string; key: string; expiresAt: Date }> =>
  asManager(db, by, "keys.manage", async (tx) => {
    const { token: key, hash } = newToken(KEY_PREFIX);
    const [row] = await tx.query<{ id: string; expiresAt: Date }>(
      `INSERT INTO katodoc.api_keys (org_id, workspace_id, label, role, key_hash, created_by, expires_at)
       SELECT org_id, id, $3, $4, $5, $6, now() + make_interval(days => $7) FROM katodoc.workspaces WHERE org_id = $1 AND slug = $2
       RETURNING id, expires_at AS "expiresAt"`,
      [by.orgId, input.workspace, input.label, input.role, hash, by.userId, input.days],
    );
    if (!row) throw new AppError("NOT_FOUND", "No such workspace.");
    await recordEvent(tx, by.orgId, { actor: by.actor, action: "api_key.create", resource: { type: "api_key", id: row.id } });
    return { ...row, key };
  });

export const listKeys = (db: Database, by: Manager) =>
  asManager(db, by, "keys.manage", (tx) =>
    tx.query(
      `SELECT k.id, k.label, k.role, w.slug AS workspace, k.created_at AS "createdAt", k.expires_at AS "expiresAt", k.last_used_at AS "lastUsedAt"
       FROM katodoc.api_keys k JOIN katodoc.workspaces w ON w.org_id = k.org_id AND w.id = k.workspace_id
       WHERE k.org_id = $1 AND k.revoked_at IS NULL ORDER BY k.created_at DESC`,
      [by.orgId],
    ),
  );

export const revokeKey = (db: Database, by: Manager, id: string): Promise<void> =>
  asManager(db, by, "keys.manage", async (tx) => {
    const done = await tx.query("UPDATE katodoc.api_keys SET revoked_at = now() WHERE org_id = $1 AND id::text = $2 AND revoked_at IS NULL RETURNING id", [by.orgId, id]);
    if (!done.length) throw new AppError("NOT_FOUND", "No such key.");
    await recordEvent(tx, by.orgId, { actor: by.actor, action: "api_key.revoke", resource: { type: "api_key", id } });
  });
