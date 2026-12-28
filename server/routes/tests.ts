/** Test sets of this installation (evals/), run from the page. */
import type { EvalJob } from "../evalJobs";
import { HttpError, send } from "../http";
import { type Call, installation, jsonBody, type Route } from "./route";

export const testRoutes: Route[] = [
  { method: "GET", path: "/admin/evals", permission: "tests.run", handle: list },
  { method: "POST", path: "/admin/evals", permission: "tests.run", handle: start },
  { method: "GET", path: "/admin/evals/:id", permission: "tests.run", handle: show },
];

async function list(c: Call) {
  const { evals } = installation(c);
  const datasets = await evals.datasets();
  const history = Object.fromEntries(await Promise.all(datasets.map(async (d) => [d.id, await evals.history(d.id)] as const)));
  return send(c.res, 200, { datasets: datasets.map(({ id, cases }) => ({ id, cases })), runs: evals.list().map(withoutOutput), history });
}

async function start(c: Call) {
  const { dataset, mode: asked } = await jsonBody(c);
  const mode = asked ?? "retrieval-only";
  if (typeof dataset !== "string") throw new HttpError(400, "INPUT", 'Body must be {"dataset": "<id from GET /admin/evals>", "mode": "retrieval-only"|"full"}');
  if (mode !== "retrieval-only" && mode !== "full") throw new HttpError(400, "INPUT", 'mode must be "retrieval-only" or "full"');
  try {
    return send(c.res, 202, await installation(c).evals.start(dataset, mode));
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "BUSY") throw new HttpError(409, "BUSY", (err as Error).message);
    if (code === "NOT_FOUND") throw new HttpError(404, "NOT_FOUND", (err as Error).message);
    throw err;
  }
}

function show(c: Call) {
  const job = installation(c).evals.get(c.params["id"]!);
  if (!job) throw new HttpError(404, "NOT_FOUND", "No such eval run");
  return send(c.res, 200, job);
}

/** Run lists leave out the output lines; GET /admin/evals/<id> has them. */
function withoutOutput({ output: _, ...job }: EvalJob) {
  return job;
}
