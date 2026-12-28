import { HttpError, send } from "../http";
import { bytesBody, type Call, jsonBody, type Route } from "./route";

export const documentRoutes: Route[] = [
  { method: "GET", path: "/documents", permission: "read", handle: async (c) => send(c.res, 200, await c.workspace.service.documents()) },
  { method: "POST", path: "/admin/reindex", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.sync()) },
  { method: "POST", path: "/admin/documents", permission: "documents.manage", handle: upload },
  { method: "DELETE", path: "/admin/documents", permission: "documents.manage", handle: remove },
  { method: "POST", path: "/admin/documents/archive", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.archiveDocument(await sourceIn(c), c.ctx)) },
  { method: "POST", path: "/admin/documents/restore", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.restoreDocument(await sourceIn(c), c.ctx)) },
  { method: "POST", path: "/admin/samples", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.loadSamples(c.ctx)) },
  { method: "DELETE", path: "/admin/samples", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.removeSamples(c.ctx)) },
];

async function upload(c: Call) {
  const filename = c.query.get("filename");
  if (!filename) throw new HttpError(400, "INPUT", "Add ?filename=<name.ext> (a path inside the documents folder is allowed: policies/travel.pdf)");
  return send(c.res, 200, await c.workspace.service.uploadDocument(filename, await bytesBody(c), c.ctx));
}

async function remove(c: Call) {
  const source = c.query.get("source");
  if (!source) throw new HttpError(400, "INPUT", "Add ?source=<path as listed in /documents>");
  return send(c.res, 200, await c.workspace.service.deleteDocument(source, c.ctx));
}

async function sourceIn(c: Call): Promise<string> {
  const { source } = await jsonBody(c);
  if (typeof source !== "string") throw new HttpError(400, "INPUT", 'Body must be {"source": "path as listed in /documents"}');
  return source;
}
