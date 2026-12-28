import { type AuditRecord, readAuditRecords } from "../../src/observability/audit";
import { HttpError, send } from "../http";
import type { Call, Route } from "./route";

export const auditRoutes: Route[] = [{ method: "GET", path: "/admin/audit", permission: "audit.read", handle: list }];

async function list(c: Call) {
  const q = c.query;
  const day = (name: string) => {
    const v = q.get(name);
    if (v !== null && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, "INPUT", `${name} must be YYYY-MM-DD`);
    return v ?? undefined;
  };
  const type = q.get("type");
  if (type !== null && !["qa", "extract", "record", "document", "register"].includes(type)) throw new HttpError(400, "INPUT", "type must be qa, extract, record, document or register");
  const records = await readAuditRecords(c.workspace.service.storage.folder("audit"), {
    since: day("since"),
    until: day("until"),
    type: (type ?? undefined) as AuditRecord["type"] | undefined,
    status: q.get("status") ?? undefined,
    userId: q.get("user") ?? undefined,
    limit: Math.min(Math.max(Number(q.get("limit") ?? 200) || 200, 1), 1000),
  });
  return send(c.res, 200, { mode: c.workspace.service.audit.mode, count: records.length, records, people: await c.workspace.service.people(records.map((r) => r.userId)) });
}
