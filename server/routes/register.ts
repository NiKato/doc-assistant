import { z } from "zod";
import { type RegisterDocument, registerToCsv } from "../../src/register/register";
import { readsEveryDocument } from "../../src/tenancy/permissions";
import { HttpError, send, sendCsv } from "../http";
import { type Call, jsonBody, type Route } from "./route";

export const registerRoutes: Route[] = [
  { method: "GET", path: "/obligations", permission: "read", handle: list },
  { method: "POST", path: "/admin/obligations", permission: "register.manage", handle: read },
  { method: "DELETE", path: "/admin/obligations", permission: "register.manage", handle: (c) => send(c.res, 200, { run: c.workspace.registerRun.stop() }) },
  { method: "POST", path: "/admin/obligations/review", permission: "register.manage", handle: review },
  { method: "DELETE", path: "/admin/obligations/review", permission: "register.manage", handle: undo },
];

const Review = z.object({
  source: z.string().min(1),
  id: z.string().min(1),
  verdict: z.enum(["confirmed", "removed"]),
  requirement: z.string().trim().min(1).max(1000).optional(),
  deadline: z.string().max(200).nullable().optional(),
  who: z.string().max(200).nullable().optional(),
  kind: z.enum(["duty", "permission"]).optional(),
  useReplacement: z.boolean().optional(),
});

/** Who decided what in these documents. Nobody else is named. */
const peopleIn = (c: Call, documents: RegisterDocument[]) => c.workspace.service.people(documents.flatMap((d) => [...(d.lines ?? []).flatMap((l) => l.checked?.by ?? []), ...(d.removed ?? []).map((r) => r.by)]));

async function list(c: Call) {
  const documents = await c.workspace.service.obligations(c.ctx);
  const people = await peopleIn(c, documents);
  if (c.query.get("format") === "csv") {
    const named = documents.map((d) => d.lines ? ({ ...d, lines: d.lines.map((l) => (l.checked && people ? { ...l, checked: { ...l.checked, by: people[l.checked.by] ?? l.checked.by } } : l)) }) : d);
    return sendCsv(c.res, "obligations.csv", registerToCsv(named));
  }
  const run = c.workspace.registerRun.state;
  // Names and counts would tell about documents this person can't see.
  const all = readsEveryDocument(c.ctx.role) || !c.workspace.service.hasBook;
  return send(c.res, 200, { documents, run: run && !all ? { status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt } : run, people });
}

async function read(c: Call) {
  const { sources } = await jsonBody(c);
  if (sources !== undefined && !(Array.isArray(sources) && sources.length && sources.every((x) => typeof x === "string"))) {
    throw new HttpError(400, "INPUT", '"sources" must be a list of paths as in GET /documents, or left out for all new and changed documents');
  }
  return send(c.res, 202, { run: await c.workspace.registerRun.start(sources as string[] | undefined, c.ctx) });
}

async function review(c: Call) {
  const body = Review.safeParse(await jsonBody(c));
  if (!body.success) throw new HttpError(400, "INPUT", body.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  const { source, id, ...input } = body.data;
  const document = await c.workspace.service.reviewObligation(source, id, input, c.ctx);
  return send(c.res, 200, { document, people: await peopleIn(c, [document]) });
}

async function undo(c: Call) {
  const [source, id] = [c.query.get("source"), c.query.get("id")];
  if (!source || !id) throw new HttpError(400, "INPUT", "Add ?source= and &id= as listed in GET /obligations");
  const document = await c.workspace.service.undoObligationReview(source, id, c.ctx);
  return send(c.res, 200, { document, people: await peopleIn(c, [document]) });
}
