import { extractionResultsToCsv } from "../../src/extraction/export";
import { FieldChange } from "../../src/extraction/review";
import { HttpError, send, sendCsv } from "../http";
import { type Call, jsonBody, type Route } from "./route";

/** Saved records belong to the person who read them; the service reports anyone else's as not there. */
export const recordRoutes: Route[] = [
  { method: "GET", path: "/records", permission: "extract", handle: list },
  { method: "GET", path: "/records/:id", permission: "extract", handle: async (c) => send(c.res, 200, await c.workspace.service.savedRecord(c.params["id"]!, c.ctx)) },
  { method: "DELETE", path: "/records/:id", permission: "extract", handle: remove },
  { method: "POST", path: "/records/:id/changes", permission: "extract", handle: change },
  { method: "DELETE", path: "/records/:id/changes", permission: "extract", handle: undo },
];

async function list(c: Call) {
  const { service } = c.workspace;
  if (c.query.get("format") !== "csv") return send(c.res, 200, { records: await service.savedRecords(c.ctx) });
  return sendCsv(c.res, "records.csv", extractionResultsToCsv(await service.savedRecordItems(c.ctx, c.query.get("kind") ?? undefined)));
}

async function remove(c: Call) {
  const id = c.params["id"]!;
  await c.workspace.service.deleteRecord(id, c.ctx);
  return send(c.res, 200, { deleted: id });
}

async function change(c: Call) {
  const body = FieldChange.safeParse(await jsonBody(c));
  if (!body.success) throw new HttpError(400, "INPUT", body.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return send(c.res, 200, await c.workspace.service.changeRecord(c.params["id"]!, body.data, c.ctx));
}

async function undo(c: Call) {
  const field = c.query.get("field");
  if (!field) throw new HttpError(400, "INPUT", "Add ?field=<name>");
  return send(c.res, 200, await c.workspace.service.undoRecordChange(c.params["id"]!, field, c.ctx));
}
