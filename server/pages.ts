/**
 * The page, scripts, stylesheet and font: read once at start-up, served from memory. A fixed map, so no request path
 * ever reaches the file system.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { PAGE_HEADERS } from "./security";

const UI_DIR = join(import.meta.dirname, "ui");

export interface Page {
  body: Buffer;
  type: string;
  cache: string;
}

const read = (file: string, type: string, cache = "no-cache"): Page => ({ body: readFileSync(join(UI_DIR, file)), type, cache });
const script = (file: string) => read(file, "text/javascript; charset=utf-8");
const html = (body: Buffer): Page => ({ body, type: "text/html; charset=utf-8", cache: "no-cache" });

const shared = (): Record<string, Page> => ({
  "/ui/app.js": script("app.js"),
  "/ui/app.css": read("app.css", "text/css; charset=utf-8"),
  "/ui/fonts/atkinson-hyperlegible-next-latin.woff2": read("fonts/atkinson-hyperlegible-next-latin.woff2", "font/woff2", "public, max-age=604800"),
});

/** One organisation, signed in with an access key. */
export const singlePages = (): Record<string, Page> => ({ "/": html(readFileSync(join(UI_DIR, "index.html"))), ...shared() });

/** Only for several organisations: accounts, members, settings. A single install and the public demo never load them. */
const MORE_SCRIPTS = ["qr.js", "account.js", "organization.js", "settings.js"];

/** The same page, told that there are accounts. The links in emails lead to /invite and /reset. */
export function multiPages(): Record<string, Page> {
  const swap = (text: string, from: string, to: string) => {
    if (text.split(from).length !== 2) throw new Error(`server/ui/index.html has changed: expected exactly one ${from}`);
    return text.replace(from, () => to);
  };
  const app = '<script src="/ui/app.js" defer></script>';
  let text = readFileSync(join(UI_DIR, "index.html"), "utf8");
  text = swap(text, '<html lang="en">', '<html lang="en" data-accounts>');
  text = swap(text, app, [app, ...MORE_SCRIPTS.map((f) => `<script src="/ui/${f}" defer></script>`)].join("\n"));
  text = swap(text, '<link rel="stylesheet" href="/ui/app.css">', '<link rel="stylesheet" href="/ui/app.css">\n<link rel="stylesheet" href="/ui/account.css">');
  const page = html(Buffer.from(text));
  return { "/": page, "/invite": page, "/reset": page, ...shared(), "/ui/account.css": read("account.css", "text/css; charset=utf-8"), ...Object.fromEntries(MORE_SCRIPTS.map((f) => [`/ui/${f}`, script(f)])) };
}

export function sendPage(res: ServerResponse, page: Page): void {
  res.writeHead(200, { "content-type": page.type, "cache-control": page.cache, ...PAGE_HEADERS });
  res.end(page.body);
}
