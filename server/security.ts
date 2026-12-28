/** What protects the browser's side: headers, https, and refusing requests that another website started. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { HttpError } from "./http";

/**
 * Strict policy for the page: only this server's own script, styles and API, no inline code, no framing.
 * Document text shown in the page is inserted as text, and this policy is the second line of defence.
 */
export const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self' data:; " +
    "form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
};

/** For answers that aren't pages: nothing in them may ever run or be embedded. */
export const API_HEADERS = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store",
};

/** Only this host: other subdomains may belong to something that has no https. */
export const HSTS = { "strict-transport-security": "max-age=31536000" };

export interface Site {
  publicUrl: string;
  /** https, and so behind a proxy that says where each request came from. */
  secure: boolean;
}

export function secure(req: IncomingMessage, res: ServerResponse, site: Site): void {
  for (const [name, value] of Object.entries({ ...API_HEADERS, ...(site.secure && HSTS) })) res.setHeader(name, value);
  // Set by our proxy. If it is missing, the request came past the proxy.
  if (site.secure && last(req.headers["x-forwarded-proto"]) !== "https") throw new HttpError(403, "HTTPS_REQUIRED", `Use ${site.publicUrl}`);
}

/** The caller's address. The proxy adds the one it saw at the end; whatever stands before it, the caller wrote. */
export function clientIp(req: IncomingMessage, site: Site): string {
  const socket = req.socket.remoteAddress ?? "";
  const ip = ((site.secure && last(req.headers["x-forwarded-for"])) || socket).replace(/^::ffff:(?=\d+\.)/, "");
  return isIP(ip) ? ip : "0.0.0.0";
}

const last = (header: string | string[] | undefined) => header?.toString().split(",").at(-1)?.trim();

/**
 * A browser adds the session cookie to requests that another website starts, but it also says which site that was.
 * So everything that changes something must come from our own page. Programs use an access key and no cookie.
 */
export function sameOrigin(req: IncomingMessage, site: Site): void {
  if (req.method === "GET" || req.method === "HEAD") return;
  if (req.headers.origin !== site.publicUrl) throw new HttpError(403, "WRONG_ORIGIN", "This request didn't come from KatoDoc's own page.");
}
