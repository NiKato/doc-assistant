import { extractionExamples, readExample } from "../../src/extraction/examples";
import { type BatchItem, extractionResultsToCsv } from "../../src/extraction/export";
import { applyReview, ReviewRequest } from "../../src/extraction/review";
import { describeKinds, resolveSpec } from "../../src/extraction/schemas";
import type { ExtractionRequest } from "../../src/service";
import { HttpError, resultStatus, send, sendCsv } from "../http";
import { bytesBody, type Call, jsonBody, type Route } from "./route";

export const extractRoutes: Route[] = [
  { method: "GET", path: "/extract/kinds", permission: "extract", handle: (c) => send(c.res, 200, { kinds: describeKinds(), examples: extractionExamples() }) },
  { method: "POST", path: "/extract", permission: "extract", handle: extractOne },
  { method: "POST", path: "/extract/batch", permission: "extract", handle: extractBatch },
  { method: "POST", path: "/extract/review", permission: "extract", handle: review },
];

async function extractOne(c: Call) {
  const { service, queue } = c.workspace;
  let result;
  if ((c.req.headers["content-type"] ?? "").startsWith("application/json")) {
    const body = await jsonBody(c);
    const kind = extractionRequest(body["kind"] ?? c.query.get("kind"), body["fields"]);
    const { text, filename, base64 } = body;
    if (typeof text === "string") {
      result = await queue.run("extractions", () => service.extract(kind, text, c.ctx));
    } else if (typeof filename === "string" && typeof base64 === "string") {
      const bytes = Buffer.from(base64, "base64");
      if (bytes.length === 0) throw new HttpError(400, "INPUT", "The file is empty");
      result = await queue.run("extractions", () => service.extractBytes(kind, bytes, filename, c.ctx));
    } else {
      throw new HttpError(400, "INPUT", 'JSON body must have "text", or "filename" and "base64"; or send the file\'s bytes with ?filename=');
    }
  } else {
    const kind = extractionRequest(c.query.get("kind"), undefined);
    const filename = c.query.get("filename");
    if (!filename) throw new HttpError(400, "INPUT", "Add ?filename=<name.ext> so the file type is known");
    const bytes = await bytesBody(c);
    if (bytes.length === 0) throw new HttpError(400, "INPUT", "Empty request body");
    result = await queue.run("extractions", () => service.extractBytes(kind, bytes, filename, c.ctx));
  }
  return send(c.res, resultStatus(result), result);
}

async function extractBatch(c: Call) {
  const { service, queue } = c.workspace;
  const { log, server } = c.shared;
  const format = c.query.get("format") ?? "json";
  if (format !== "json" && format !== "csv") throw new HttpError(400, "INPUT", "format must be json or csv");
  const body = await jsonBody(c);
  const kind = extractionRequest(body["kind"], body["fields"]);
  const { save, files: sent } = body;
  if (save !== undefined && typeof save !== "boolean") throw new HttpError(400, "INPUT", "save must be true or false");
  if (!Array.isArray(sent) || sent.length === 0) throw new HttpError(400, "INPUT", "files must be a non-empty array");
  if (sent.length > server.maxBatchFiles) throw new HttpError(400, "INPUT", `At most ${server.maxBatchFiles} files per batch (got ${sent.length})`);
  const files = await Promise.all(
    sent.map(async (f, i) => {
      const { filename, base64, source, text, example } = (f ?? {}) as Record<string, unknown>;
      if (typeof filename === "string" && typeof base64 === "string") return { filename, bytes: Buffer.from(base64, "base64") };
      if (typeof source === "string") return { ...(await service.documentFile(source, c.ctx)), source };
      if (typeof text === "string") return { filename: "pasted-text.txt", bytes: Buffer.from(text, "utf8") };
      if (typeof example === "string") return readExample(example);
      throw new HttpError(400, "INPUT", `files[${i}] must be {"filename": "...", "base64": "..."}, {"source": "..."}, {"text": "..."} or {"example": "..."}`);
    }),
  );
  // All of them within the limit or none: half a batch helps nobody. One file at a time through the queue, so a big
  // batch doesn't starve people asking questions.
  const work = await queue.several("extractions", files.length);
  const items: (BatchItem & { id?: string; notSaved?: true })[] = [];
  try {
    for (const f of files) {
      const result = await work.run(() => service.extractBytes(kind, f.bytes, f.filename, c.ctx));
      const item: (typeof items)[number] = { file: f.filename, result };
      items.push(item);
      if (!save || result.status === "error") continue;
      try {
        // The path in the app, not a changed spelling of it, so that deleting the document finds the record.
        Object.assign(item, await service.saveRecord({ kind, file: f.filename, ...("source" in f ? { source: f.filename } : {}), result }, c.ctx));
      } catch (err) {
        // Reading took minutes: hand the record over even if it can't be kept.
        log({ level: "error", msg: "record not saved", error: String(err) });
        item.notSaved = true;
      }
    }
  } finally {
    await work.end();
  }
  if (format === "csv") return sendCsv(c.res, "extraction.csv", extractionResultsToCsv(items));
  const counts = countByStatus(items);
  // csv=1 adds the CSV export to the JSON response, so a UI can offer both downloads from one run.
  return send(c.res, 200, c.query.get("csv") === "1" ? { counts, items, csv: extractionResultsToCsv(items) } : { counts, items });
}

async function review(c: Call) {
  const body = ReviewRequest.safeParse(await jsonBody(c));
  if (!body.success) throw new HttpError(400, "INPUT", body.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const items = applyReview(body.data);
  return send(c.res, 200, { counts: countByStatus(items), items, csv: extractionResultsToCsv(items) });
}

/** A built-in kind, or custom fields. Validated here so a bad request is a 400 before any model work. */
function extractionRequest(kind: unknown, fields: unknown): ExtractionRequest {
  try {
    resolveSpec(kind, fields);
  } catch (err) {
    throw new HttpError(400, "INPUT", (err as Error).message);
  }
  return kind === "custom" ? { custom: fields } : (kind as ExtractionRequest);
}

function countByStatus(items: BatchItem[]) {
  const counts = { ok: 0, incomplete: 0, invalid: 0, error: 0 };
  for (const it of items) counts[it.result.status] += 1;
  return counts;
}
