/** The pages for several organisations: what the server gives out, and what must hold for scripts that share a page. */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { authRoutes } from "../server/auth/routes";
import { workspaceRoutes } from "../server/auth/handler";
import { multiPages, singlePages } from "../server/pages";
import { ORG_PERMISSIONS } from "../src/tenancy/permissions";

const UI = join(import.meta.dirname, "../server/ui");
const SCRIPTS = ["app.js", "qr.js", "account.js", "organization.js", "settings.js"];
const ONLY_MULTI = ["qr.js", "account.js", "organization.js", "settings.js", "account.css"];
const read = (file: string) => readFile(join(UI, file), "utf8");
const scripts = async () => Promise.all(SCRIPTS.map(async (name) => ({ name, text: await read(name) })));

describe("what is served", () => {
  it("is every file of the page, and nothing about accounts in a single install", async () => {
    const [single, multi] = [singlePages(), multiPages()];
    const files = (await readdir(UI)).filter((f) => /\.(js|css)$/.test(f)).map((f) => `/ui/${f}`).sort();
    expect(Object.keys(multi).filter((p) => /\.(js|css)$/.test(p)).sort()).toEqual(files);
    expect(Object.keys(single).sort()).toEqual(["/", "/ui/app.css", "/ui/app.js", "/ui/fonts/atkinson-hyperlegible-next-latin.woff2"]);
    const page = single["/"]!.body.toString();
    expect(page).toBe(await read("index.html"));
    expect(page).not.toContain("data-accounts");
    for (const f of ONLY_MULTI) expect(page).not.toContain(f);
  });

  it("is one page for signing in, invites and new passwords, which loads each script once and app.js first", () => {
    const pages = multiPages();
    const page = pages["/"]!.body.toString();
    expect([pages["/invite"], pages["/reset"]]).toEqual([pages["/"], pages["/"]]);
    expect(page).toContain('<html lang="en" data-accounts>');
    expect([...page.matchAll(/<script src="\/ui\/([^"]+)" defer><\/script>/g)].map((m) => m[1])).toEqual(SCRIPTS);
    expect(page.match(/<script/g)).toHaveLength(SCRIPTS.length); // none written into the page: the policy forbids it
    for (const [, url] of page.matchAll(/(?:src|href)="(\/[^"]*)"/g)) expect(pages, url).toHaveProperty([url!]);
  });

  it("never takes an address that a route needs", () => {
    for (const path of Object.keys(multiPages())) expect(authRoutes.map((r) => r.path)).not.toContain(path);
  });
});

describe("the scripts", () => {
  it("never write text into the page as HTML, and keep nothing in the browser but the single install's key", async () => {
    for (const { name, text } of await scripts()) {
      expect(text, name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
      if (name !== "app.js") expect(text, name).not.toMatch(/localStorage|document\.cookie|indexedDB/);
    }
  });

  it("don't use a name twice: they share one page, and the second one would stop the script", async () => {
    const names = (await scripts()).flatMap(({ text }) => [...text.matchAll(/^(?:async )?(?:function\*?|const|let|class) ([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]!));
    expect(names.length).toBeGreaterThan(150);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });

  it("call only routes that exist", async () => {
    const known = [
      ...authRoutes.map((r) => `${r.method} ${r.path}`),
      ...workspaceRoutes.map((r) => `${r.method} ${r.path}`),
    ].map((r) => r.replace(/:\w+/g, ":x"));
    const called: string[] = [];
    for (const { name, text } of await scripts()) {
      if (name === "app.js") continue;
      const clean = (path: string) => path.replace(/\$\{[^}]*\}/g, ":x").replace(/\?.*$/, "");
      for (const [, method, org, path] of text.matchAll(/call\("(\w+)", (orgPath\()?(?:["`]([^"`]*)["`])?/g)) called.push(`${method} ${org ? "/o/:x" : ""}${clean(path ?? "")}`);
      for (const [, path, rest] of text.matchAll(/\bapi\(["`]([^"`]*)["`](, \{ method: "\w+")?/g)) called.push(`${/"(\w+)"$/.exec(rest ?? "")?.[1] ?? "GET"} ${clean(path!)}`);
    }
    expect(called.length).toBeGreaterThan(30);
    expect(called.filter((c) => !known.includes(c))).toEqual([]);
  });
});

describe("the security log", () => {
  it("has words for everything the server writes into it about workspaces, documents and organisations", async () => {
    const root = join(import.meta.dirname, "..");
    const files = (await Promise.all(["src/tenancy", "server/auth"].map(async (d) => (await readdir(join(root, d))).map((f) => join(root, d, f))))).flat();
    const source = (await Promise.all(files.map((f) => readFile(f, "utf8")))).join("\n");
    const written = new Set([...source.matchAll(/"((?:person|invite|api_key|data_key|document|workspace|export|organization)\.[a-z_]+)"/g)].map((m) => m[1]!));
    for (const other of [...ORG_PERMISSIONS, "organization.json"]) written.delete(other); // rights, and a file of the export
    const page = await read("organization.js");
    expect(written.size).toBeGreaterThan(30);
    expect([...written].filter((action) => !page.includes(`"${action}": (`))).toEqual([]);
  });
});

describe("the QR code", () => {
  // Codes with these fingerprints were read back, letter by letter, by the QR reader of macOS (CoreImage) on 2026-12-28.
  const READ_BACK: [length: number, size: number, fingerprint: string][] = [
    [14, 21, "f45a4d73c34279a2"],
    [62, 33, "539ec1c41d76a254"],
    [106, 41, "7fe88c929c2be01b"],
    [130, 49, "cfec6712915538db"],
    [152, 49, "ef4ad47e65ec798c"],
    [180, 53, "88655f9554e8d391"],
    [213, 57, "643b83e8a1d3f582"],
    [251, 61, "f7a7dc266ab9071a"],
    [287, 65, "0513491176d20e20"],
    [331, 69, "939a403f4a4b0675"],
    [412, 77, "9a58dec0317897ce"],
    [504, 85, "59d81ad053a75eaa"],
    [624, 93, "d1c23dbf2f7742e5"],
    [666, 97, "47a1c48b8739f8ad"],
  ];
  const code = async () => {
    const page: { TextEncoder: typeof TextEncoder; qrCode?: (text: string) => boolean[][] } = { TextEncoder };
    runInNewContext(`${await read("qr.js")}\nthis.qrCode = qrCode;`, page);
    return page.qrCode!;
  };
  const text = (length: number) => "otpauth://totp/KatoDoc:ola%40example.com?secret=".padEnd(length, "KB3HQ6L2KFIHKYKJ").slice(0, length);

  it("is still the one that a real reader has read", async () => {
    const qrCode = await code();
    expect(READ_BACK.length).toBeGreaterThan(0);
    for (const [length, size, fingerprint] of READ_BACK) {
      const rows = qrCode(text(length));
      expect(rows.length).toBe(size);
      expect(createHash("sha256").update(rows.map((r) => r.map(Number).join("")).join("\n")).digest("hex").slice(0, 16), `${length} letters`).toBe(fingerprint);
    }
  });

  it("refuses what doesn't fit instead of drawing something wrong", async () => {
    const qrCode = await code();
    expect(qrCode("a".repeat(666)).length).toBe(97);
    expect(() => qrCode("a".repeat(667))).toThrow();
    expect(() => qrCode(`${"a".repeat(665)}š`)).toThrow(); // two bytes
  });
});
