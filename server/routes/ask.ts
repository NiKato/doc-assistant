import { HttpError, resultStatus, send } from "../http";
import { type Call, jsonBody, type Route } from "./route";

export const askRoutes: Route[] = [
  { method: "POST", path: "/ask", permission: "read", handle: ask },
  { method: "POST", path: "/warm", permission: "read", handle: warm },
];

async function ask(c: Call) {
  const { req, res, ctx } = c;
  const { service, queue } = c.workspace;
  const { question, fresh = false } = await jsonBody(c);
  if (typeof question !== "string" || typeof fresh !== "boolean") {
    throw new HttpError(400, "INPUT", 'Body must be {"question": "..."}, optionally with "fresh": true');
  }
  // An earlier answer needs no model, so it doesn't wait behind questions that do.
  const earlier = fresh ? undefined : await service.recall(question, ctx);
  if (!earlier && req.headers.accept?.includes("application/x-ndjson")) {
    // The status line goes out with the first event, so a full queue is still a plain 503, and a limit a 429.
    const event = (e: Record<string, unknown>) => {
      if (!res.headersSent) {
        res.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-accel-buffering": "no", // nginx would otherwise hold the events back until the end
        });
      }
      res.write(`${JSON.stringify(e)}\n`);
    };
    const result = await queue.run(
      "questions",
      () => service.ask(question, ctx, { fresh, onPassages: (passages) => event({ event: "passages", passages }) }),
      (ahead) => event({ event: "queued", ahead }),
    );
    if (res.headersSent) {
      event({ event: "result", result });
      return res.end();
    }
    // Nothing to report on the way (declined by the search, or failed before it): plain JSON, as without streaming.
    return send(res, resultStatus(result), result);
  }
  const result = earlier ?? (await queue.run("questions", () => service.ask(question, ctx, { fresh })));
  return send(res, resultStatus(result), result);
}

function warm(c: Call) {
  const { limiter, log } = c.shared;
  // If the model is at work for someone, it is loaded, and their request matters more.
  const warming = limiter.stats.active === 0 ? c.workspace.service.warmUp() : undefined;
  warming?.catch((err) => log({ level: "warn", msg: "warm-up failed", error: (err as Error).message }));
  return send(c.res, 202, { warming: warming !== undefined });
}
