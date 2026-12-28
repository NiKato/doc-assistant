import { basename } from "node:path";
import { z } from "zod";
import { openLink, sealLink } from "../downloads";
import { HttpError, send, sendFile } from "../http";
import { bytesBody, type Call, jsonBody, type Route } from "./route";

export const documentRoutes: Route[] = [
  { method: "GET", path: "/documents", permission: "read", handle: async (c) => send(c.res, 200, await c.workspace.service.documents(c.ctx)) },
  { method: "POST", path: "/documents/link", permission: "read", handle: link },
  { method: "GET", path: "/documents/file", permission: "read", handle: download },
  { method: "POST", path: "/admin/reindex", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.sync()) },
  { method: "POST", path: "/admin/documents", permission: "documents.manage", handle: upload },
  { method: "DELETE", path: "/admin/documents", permission: "documents.manage", handle: remove },
  { method: "POST", path: "/admin/documents/archive", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.archiveDocument(await sourceIn(c), c.ctx)) },
  { method: "POST", path: "/admin/documents/restore", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.restoreDocument(await sourceIn(c), c.ctx)) },
  { method: "GET", path: "/admin/documents/access", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.documentAccess(sourceAsked(c))) },
  { method: "POST", path: "/admin/documents/access", permission: "documents.manage", handle: setAccess },
  { method: "POST", path: "/admin/redaction", permission: "documents.manage", handle: setRedaction },
  { method: "POST", path: "/admin/samples", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.loadSamples(c.ctx)) },
  { method: "DELETE", path: "/admin/samples", permission: "documents.manage", handle: async (c) => send(c.res, 200, await c.workspace.service.removeSamples(c.ctx)) },
];

async function upload(c: Call) {
  const filename = c.query.get("filename");
  if (!filename) throw new HttpError(400, "INPUT", "Add ?filename=<name.ext> (a path inside the documents folder is allowed: policies/travel.pdf)");
  const access = c.query.get("access");
  if (access !== null && access !== "restricted") throw new HttpError(400, "INPUT", "access can only be restricted. Without it a new document is open to the workspace, and one that is there keeps its access.");
  return send(c.res, 200, await c.workspace.service.uploadDocument(filename, await bytesBody(c), c.ctx, { restricted: access === "restricted" }));
}

async function remove(c: Call) {
  return send(c.res, 200, await c.workspace.service.deleteDocument(sourceAsked(c), c.ctx));
}

function sourceAsked(c: Call): string {
  const source = c.query.get("source");
  if (!source) throw new HttpError(400, "INPUT", "Add ?source=<path as listed in /documents>");
  return source;
}

const Access = z.discriminatedUnion("access", [
  z.strictObject({ source: z.string().min(1), access: z.literal("workspace") }),
  z.strictObject({ source: z.string().min(1), access: z.literal("restricted"), readers: z.array(z.string().min(1).max(200)).max(1000) }),
]);
async function setAccess(c: Call) {
  const body = Access.safeParse(await jsonBody(c));
  if (!body.success) throw new HttpError(400, "INPUT", 'Body must be {"source": "...", "access": "workspace"} or {"source": "...", "access": "restricted", "readers": [ids of members]}');
  const { source, access } = body.data;
  return send(c.res, 200, await c.workspace.service.setDocumentAccess(source, access, body.data.access === "restricted" ? body.data.readers : [], c.ctx));
}

async function setRedaction(c: Call) {
  const { personal } = await jsonBody(c);
  if (typeof personal !== "boolean") throw new HttpError(400, "INPUT", 'Body must be {"personal": true} or {"personal": false}');
  return send(c.res, 200, await c.workspace.service.setRedactPersonal(personal, c.ctx));
}

async function link(c: Call) {
  const { token, expiresAt } = sealLink(c.ctx, await c.workspace.service.downloadable(await sourceIn(c), c.ctx));
  // Relative to the workspace's address, like the paths in the list of routes.
  return send(c.res, 200, { path: `/documents/file?link=${token}`, expiresAt });
}

async function download(c: Call) {
  const target = openLink(c.ctx, c.query.get("link") ?? "");
  if (!target) throw new HttpError(404, "NOT_FOUND", "This link has ended or isn't yours. Ask for a new one.");
  return sendFile(c.res, basename(target.source), await c.workspace.service.download(target, c.ctx));
}

async function sourceIn(c: Call): Promise<string> {
  const { source } = await jsonBody(c);
  if (typeof source !== "string") throw new HttpError(400, "INPUT", 'Body must be {"source": "path as listed in /documents"}');
  return source;
}
