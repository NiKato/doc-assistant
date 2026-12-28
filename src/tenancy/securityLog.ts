import type { Tx } from "../db/database";

export interface Actor {
  type: "user" | "api_key" | "operator" | "system";
  id: string;
  /** Where the request came from, if there was one. */
  from?: { ip?: string; userAgent?: string; requestId?: string };
}

export interface SecurityEvent {
  actor: Actor;
  /** thing.verb, e.g. organization.create */
  action: string;
  resource?: { type: string; id: string };
  outcome?: "ok" | "refused" | "failed";
}

/** In the same transaction as what it describes: if the entry can't be written, the change doesn't happen either. */
export async function recordEvent(tx: Tx, orgId: string, e: SecurityEvent): Promise<void> {
  const from = e.actor.from ?? {};
  await tx.query(
    `INSERT INTO katodoc.audit_logs (org_id, actor_type, actor_id, action, resource_type, resource_id, outcome, ip, user_agent, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [orgId, e.actor.type, e.actor.id, e.action, e.resource?.type ?? null, e.resource?.id ?? null, e.outcome ?? "ok", from.ip ?? null, from.userAgent?.slice(0, 400) ?? null, from.requestId ?? null],
  );
}
