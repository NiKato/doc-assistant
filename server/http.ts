/** Reading requests and sending answers: shared by every route. */
import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** HTTP status for an AppError code inside a result. Expected outcomes (answered, declined…) are 200. */
export const STATUS_BY_CODE: Record<string, number> = {
  INPUT: 400,
  INGEST: 422, // the file could not be parsed (corrupt PDF, broken JSON…): the client's file, not a server fault
  INDEX_MISSING: 503,
  INDEX_INCOMPATIBLE: 503,
  LLM_UNAVAILABLE: 503,
  EMBEDDING_API: 503,
  LLM_RATE_LIMIT: 429,
  LLM_AUTH: 502,
  LLM_BAD_REQUEST: 502,
  LLM_BUDGET: 503,
  LLM_API: 502,
  LLM_REFUSAL: 422,
  LLM_TRUNCATED: 502,
  LLM_INVALID_OUTPUT: 502,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  CONFLICT: 409,
  READ_ONLY: 409,
  CONFIG: 500,
};

/** The status for a result that says itself whether it worked. */
export const resultStatus = (result: { status: string; code?: string }) => (result.status === "error" ? (STATUS_BY_CODE[result.code ?? ""] ?? 500) : 200);

export function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (res.headersSent) return void res.end();
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

export function sendCsv(res: ServerResponse, filename: string, csv: string) {
  res.writeHead(200, {
    "content-type": "text/csv; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-disposition": `attachment; filename="${filename}"`,
  });
  res.end(csv);
}

export async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const tooLarge = () => new HttpError(413, "TOO_LARGE", `Body over ${Math.round(max / 1024 / 1024)} MB`);
  if (Number(req.headers["content-length"] ?? 0) > max) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw tooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req: IncomingMessage, max: number): Promise<Record<string, unknown>> {
  const raw = await readBody(req, max);
  try {
    const v = JSON.parse(raw.toString("utf8")) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Body must be a JSON object");
  }
}
