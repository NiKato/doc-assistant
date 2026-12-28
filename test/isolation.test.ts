/**
 * Several organisations in one server: nobody gets at another one's documents, answers or records. Every route in
 * server/routes/ is tried from outside; a route without a case below fails the first test.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { type Accounts, openAccounts } from "../server/auth/accounts";
import { Attempts } from "../server/auth/attempts";
import type { AccountsConfig } from "../server/auth/config";
import { authRoutes } from "../server/auth/routes";
import { createAccountsHandler, workspaceRoutes } from "../server/auth/handler";
import { Limiter } from "../server/limiter";
import { routes } from "../server/routes";
import { openWorkspaces, retention } from "../server/workspaces";
import { loadConfig } from "../src/config";
import { createMasterKeyFile, fileKeyProvider, type KeyProvider } from "../src/crypto/keyProvider";
import { type Database, openDatabase } from "../src/db/database";
import { migrate } from "../src/db/migrate";
import { LocalHashEmbedder } from "../src/embeddings/local";
import { AppError } from "../src/errors";
import type { StructuredLlm, StructuredRequest, StructuredResponse } from "../src/llm/structuredLlm";
import { createKey } from "../src/tenancy/apiKeys";
import type { WorkspaceRef } from "../src/tenancy/context";
import { createOrganization } from "../src/tenancy/organizations";
import { orgDataKeys } from "../src/tenancy/orgKeys";
import { can, type Role, ROLES } from "../src/tenancy/permissions";
import { emptyUsage } from "../src/types";
import { type Answer, appCode, Browser as AnyBrowser, PASSWORD, SITE } from "./browser";
import { postgresBin, startPostgres, type TestServer } from "./postgres";

const bin = postgresBin();
if (!bin) console.warn("PostgreSQL is not installed here: the isolation tests are skipped, not passed.");

const QUESTION = "How many days of leave do employees get?";
const says = (org: Org) => `Employees of ${org.word} get ${org.days} days of leave.`;

/** Reads what it is given, like a model, and keeps it for the tests. */
class ReadingLlm implements StructuredLlm {
  readonly model = "reading";
  seen: string[] = [];
  broken: Error | undefined;
  async generate<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    const text = req.messages.map((m) => m.content).join("\n");
    this.seen.push(text);
    if (this.broken) throw this.broken;
    await new Promise((r) => setTimeout(r, 5));
    const quote = /Employees of \w+ get \d+ days of leave\./.exec(text)?.[0];
    const chunk = [...text.matchAll(/<chunk id="([^"]+)"[^>]*>\n([^<]*)/g)].find((m) => m[2]!.includes(quote ?? "\0"))?.[1];
    const data = req.purpose === "qa.answer"
      ? quote
        ? { interpretations: ["leave"], status: "answered", answer: quote, citations: [{ chunk_id: chunk, quote }], clarifying_question: null, missing_information: null }
        : { interpretations: [], status: "insufficient_context", answer: "", citations: [], clarifying_question: null, missing_information: "leave" }
      : req.purpose === "extract.custom" ? { days: { value: quote ? Number(/\d+/.exec(quote)![0]) : null, evidence: quote ?? null } }
      : { title: "Leave", owner_team: null, effective_date: null, applies_to: [], obligations: quote ? [{ requirement: "Give leave", deadline: null, evidence: quote, who: null }] : [], contact_email: null };
    return { data: req.schema.parse(data) as z.infer<S>, rawText: "", usage: emptyUsage(), model: this.model, servedByFallback: false };
  }
}

interface Org extends WorkspaceRef {
  slug: string;
  /** Only in this organisation's documents. */
  word: string;
  days: number;
  at: string;
  owner: AnyBrowser;
  /** An access key with the role admin. */
  key: string;
  record: string;
  line: string;
}
/** What a request needs that belongs to one organisation. */
type Own = Pick<Org, "word" | "days" | "record" | "line">;
interface Case {
  query?: (o: Own) => Record<string, string>;
  body?: (o: Own) => unknown;
  /** The answer in one's own workspace. Default 200. */
  own?: number;
  /** Names something of the organisation, which another one must not find at its own address either. */
  names?: true;
}

const RECORD = { kind: "custom", fields: [{ name: "days", type: "number", required: true, description: "Days of leave" }], save: true };
const source = (o: Own) => `only/${o.word}.md`;
const text = (o: Own) => Buffer.from(`# Leave\n\nEmployees of ${o.word} get ${o.days} days of leave.`);
/** One good request for every route, in an order that works from the first to the last. */
const CASES: Record<string, Case> = {
  "POST /admin/samples": { own: 409 }, // only into a workspace without documents
  "DELETE /admin/samples": {},
  "GET /documents": {},
  "POST /ask": { body: () => ({ question: QUESTION }) },
  "POST /warm": { own: 202 },
  "GET /obligations": {},
  "POST /admin/obligations/review": { body: (o) => ({ source: source(o), id: o.line, verdict: "confirmed" }), names: true },
  "DELETE /admin/obligations/review": { query: (o) => ({ source: source(o), id: o.line }), names: true },
  "POST /admin/obligations": { body: (o) => ({ sources: [source(o)] }), own: 202, names: true },
  "DELETE /admin/obligations": {},
  "GET /extract/kinds": {},
  "POST /extract": { body: () => ({ kind: "policy", text: "Doors are locked at night." }) },
  "POST /extract/batch": { body: (o) => ({ ...RECORD, files: [{ source: source(o) }] }), names: true },
  "POST /extract/review": { body: () => ({ items: [{ file: "a.txt", result: { status: "error", code: "INPUT", message: "x", attempts: 0, traceId: "t" } }], changes: [] }) },
  "GET /records": {},
  "GET /records/:id": { names: true },
  "POST /records/:id/changes": { body: () => ({ field: "days", value: 5 }), names: true },
  "DELETE /records/:id/changes": { query: () => ({ field: "days" }), names: true },
  "DELETE /records/:id": { names: true },
  "GET /admin/audit": {},
  "POST /admin/documents": { query: () => ({ filename: "policies/new.md" }), body: () => Buffer.from("# New\n\nNothing yet.") },
  "POST /admin/documents/archive": { body: (o) => ({ source: source(o) }), names: true },
  "POST /admin/documents/restore": { body: (o) => ({ source: source(o) }), names: true },
  "DELETE /admin/documents": { query: (o) => ({ source: source(o) }), names: true },
  "POST /admin/reindex": {},
};
const cases = Object.entries(CASES).map(([name, c]) => {
  const [method, path] = name.split(" ") as [string, string];
  return { name, method, c, path: (o: Own) => `${path.replace(":id", o.record)}${c.query ? `?${new URLSearchParams(c.query(o))}` : ""}` };
});

it("has a case for every route, and leaves out only what belongs to an installation", () => {
  const name = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
  expect(Object.keys(CASES).sort()).toEqual(workspaceRoutes.map(name).sort());
  const left = routes.filter((r) => !(workspaceRoutes as readonly unknown[]).includes(r)).map(name);
  expect(left).toEqual(["GET /health", "GET /admin/evals", "POST /admin/evals", "GET /admin/evals/:id"]);
  // The short addresses for access keys must not hide a route for accounts, or the other way round.
  expect(authRoutes.map((r) => r.path.split("/")[1]).filter((first) => workspaceRoutes.some((r) => r.path.split("/")[1] === first))).toEqual([]);
});

describe.skipIf(!bin)("organisations in one server", () => {
  let dir: string;
  let root: string;
  let master: KeyProvider;
  let pgServer: TestServer;
  let db: Database;
  let accounts: Accounts;
  let server: Server;
  let port: number;
  let llm = new ReadingLlm();
  const logs: string[] = [];
  const log = (line: Record<string, unknown>) => void logs.push(JSON.stringify(line));
  const operator = { type: "operator", id: "test" } as const;
  const config: AccountsConfig = { databaseUrl: "", publicUrl: SITE, secure: true, secret: "test-only-Zk3v9Qp1Lx7Wm5Rt8Yb2", mail: { folder: "unused" } };
  const admin = <R = Record<string, any>>(sql: string, values?: unknown[]) => pgServer.admin<R>("kd", sql, values);
  class Browser extends AnyBrowser {
    constructor() {
      super(() => port);
    }
  }

  /** A server that knows nothing yet: what it says comes from the files and the database. */
  async function start(opts: { env?: Record<string, string>; open?: number } = {}) {
    await stop();
    const app = loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local", MASTER_KEY_FILE: join(dir, "master.key"), ...opts.env });
    const limiter = new Limiter(4, 200);
    const workspaces = openWorkspaces({ config: { app, root, open: opts.open ?? 10 }, db, master, embedder: new LocalHashEmbedder(), llm, limiter, log });
    server = createServer(createAccountsHandler({
      db, accounts, mailer: { send: async () => {} }, attempts: new Attempts(), publicUrl: SITE, site: config, log, workspaces,
      shared: { server: { maxBodyBytes: 200_000, maxBatchFiles: 5, llmConcurrency: 4, maxQueue: 200 }, limiter, log }, onUse: retention(log),
    }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  }
  const stop = () => new Promise((r) => (server?.listening ? server.close(r) : r(undefined)));

  let count = 0;
  async function person(label: string, factor = false) {
    const made = (await accounts.createPerson({ email: `${label}${++count}@example.com`, name: label, password: PASSWORD }))!;
    const browser = new Browser();
    await browser.signIn(made.email);
    if (factor) {
      const { body } = await browser.post("/me/second-factor", { password: PASSWORD });
      expect((await browser.post("/me/second-factor/confirm", { code: appCode(body.uri) })).status).toBe(200);
    }
    return { id: made.id, browser };
  }
  const join_ = (ref: { orgId: string }, userId: string, role: Role) =>
    db.withTenant(ref, (tx) => tx.query("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [ref.orgId, userId, role]));
  const keyFor = async (o: { orgId: string }, ownerId: string, role: "admin" | "member" | "viewer", workspace = "main") =>
    (await createKey(db, { orgId: o.orgId, userId: ownerId, actor: { type: "user", id: ownerId } }, { label: `${role} key`, role, workspace, days: 1 })).key;
  const withKey = (key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Browser().send(method, path, body, { authorization: `Bearer ${key}`, origin: undefined, ...headers });

  async function finished(o: Pick<Org, "at" | "owner">) {
    await vi.waitFor(async () => expect((await o.owner.get(`${o.at}/obligations`)).body.run.status).toMatch(/finished|stopped/), { timeout: 5000 });
  }
  async function organization(word: string, days: number, boss?: { id: string; browser: AnyBrowser }): Promise<Org & { ownerId: string }> {
    const owner = boss ?? (await person("owner", true));
    const slug = `org-${++count}`;
    const ref = await createOrganization(db, { slug, name: `Org ${count}`, ownerId: owner.id }, operator);
    const o = { ...ref, slug, word, days, at: `/o/${slug}/w/main`, owner: owner.browser, ownerId: owner.id, key: await keyFor(ref, owner.id, "admin"), record: "", line: "" };
    await fill(o);
    return o;
  }
  /** The same file names and the same question everywhere; the text differs. */
  async function fill(o: Org) {
    const ok = async (a: Promise<Answer>) => { const { status, body } = await a; expect(status, JSON.stringify(body)).toBeLessThan(300); return body; };
    await ok(o.owner.send("POST", `${o.at}/admin/documents?filename=policies/leave.md`, text(o)));
    await ok(o.owner.send("POST", `${o.at}/admin/documents?filename=${source(o)}`, text(o)));
    expect(await ok(o.owner.post(`${o.at}/ask`, { question: QUESTION }))).toMatchObject({ status: "answered", answer: says(o) });
    await ok(o.owner.post(`${o.at}/admin/obligations`));
    await finished(o);
    o.line = (await ok(o.owner.get(`${o.at}/obligations`))).documents.find((d: any) => d.source === source(o)).lines[0].id;
    o.record = (await ok(o.owner.post(`${o.at}/extract/batch`, { ...RECORD, files: [{ source: source(o) }] }))).items[0].id;
    expect(o.record).toBeTruthy();
  }
  const filesOf = async (org?: { orgId: string }) => {
    const top = org ? join(root, org.orgId) : root;
    const all = (await readdir(top, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort();
    return Promise.all(all.map(async (path) => ({ path, bytes: await readFile(path) })));
  };
  const fingerprint = async (org: { orgId: string }) => (await filesOf(org)).map((f) => `${f.path} ${createHash("sha256").update(f.bytes).digest("hex")}`);
  const ask = (b: AnyBrowser, at: string, more: Record<string, unknown> = {}) => b.post(`${at}/ask`, { question: QUESTION, ...more });

  let a: Org & { ownerId: string };
  let b: Org & { ownerId: string };
  const team = {} as Record<Role, { id: string; browser: AnyBrowser }>;
  let outsider: { id: string; browser: AnyBrowser };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "isolation-"));
    root = join(dir, "workspaces");
    await createMasterKeyFile(join(dir, "master.key"));
    master = await fileKeyProvider(join(dir, "master.key"));
    pgServer = await startPostgres(bin!);
    await pgServer.admin("postgres", "CREATE ROLE host_admin LOGIN CREATEROLE");
    await pgServer.admin("postgres", "CREATE DATABASE kd OWNER host_admin");
    await migrate(pgServer.url("host_admin", "kd"), join(import.meta.dirname, "../db/migrations"), { apply: true });
    await admin("CREATE ROLE server LOGIN IN ROLE katodoc_app");
    config.databaseUrl = pgServer.url("server", "kd");
    db = openDatabase(config.databaseUrl, { log });
    accounts = openAccounts(config, { send: async () => {} }, log);
    await start();
    [a, b, team.admin, team.member, team.viewer, outsider] = await Promise.all([
      organization("Acmefolk", 21), organization("Birchfolk", 34), person("admin", true), person("member"), person("viewer"), person("outsider"),
    ]);
    team.owner = { id: a.ownerId, browser: a.owner };
    for (const role of ["admin", "member", "viewer"] as const) await join_(a, team[role].id, role);
  }, 90_000);
  afterAll(async () => {
    await stop();
    await accounts?.close();
    await db?.close();
    await pgServer?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("answers every route in one's own workspace, signed in or with a key: the cases are good requests", async () => {
    const [c, d] = await Promise.all([organization("Cedarfolk", 11), organization("Dalefolk", 12)]);
    for (const { name, method, c: k, path } of cases) {
      const mine = await c.owner.send(method, c.at + path(c), k.body?.(c));
      expect(`${name} ${mine.status}`, JSON.stringify(mine.body)).toBe(`${name} ${k.own ?? 200}`);
      // The saved record is its owner's, and so not the key's.
      const personal = path(d).startsWith("/records/");
      const short = await withKey(d.key, method, path(d), k.body?.(d));
      expect(`${name} ${short.status}`, JSON.stringify(short.body)).toBe(`${name} ${personal ? 404 : (k.own ?? 200)}`);
      if (name.endsWith("/admin/obligations")) await Promise.all([finished(c), finished(d)]);
    }
  });

  it("says 404 at another organisation's address, on every route, as for one that doesn't exist, and does nothing", async () => {
    const [before, asked] = [await fingerprint(b), llm.seen.length];
    const viewerKey = await keyFor(a, a.ownerId, "viewer");
    for (const { name, method, c, path } of cases) {
      const callers: Record<string, (at: string) => Promise<Answer>> = {
        "owner of A": (at) => a.owner.send(method, at + path(b), c.body?.(b)),
        "member of A": (at) => team.member.browser.send(method, at + path(b), c.body?.(b)),
        "in no organisation": (at) => outsider.browser.send(method, at + path(b), c.body?.(b)),
        "key of A": (at) => withKey(a.key, method, at + path(b), c.body?.(b)),
        "viewer key of A": (at) => withKey(viewerKey, method, at + path(b), c.body?.(b)),
      };
      for (const [who, send] of Object.entries(callers)) {
        const [there, nowhere] = await Promise.all([send(b.at), send("/o/nowhere/w/main")]);
        expect(`${name}, ${who}: ${there.status}`).toBe(`${name}, ${who}: 404`);
        expect(there.body).toEqual(nowhere.body);
        expect(Object.keys(there.headers)).toEqual(Object.keys(nowhere.headers));
      }
      expect(`${name}: ${(await new Browser().send(method, b.at + path(b), c.body?.(b))).status}`).toBe(`${name}: 401`);
      expect(`${name}: ${(await withKey(`${b.key}x`, method, b.at + path(b), c.body?.(b))).status}`).toBe(`${name}: 401`);
    }
    expect(await fingerprint(b)).toEqual(before);
    expect(llm.seen.length).toBe(asked);
  });

  it("doesn't find another organisation's records, documents or lines at one's own address", async () => {
    // Before the attempts: the log of A will name what A asked for.
    for (const { name, method, c, path } of cases.filter((k) => k.method === "GET" && !k.c.names)) {
      expect(JSON.stringify((await a.owner.send(method, a.at + path(a), c.body?.(a))).body), name).not.toMatch(/Birchfolk|34 days/);
    }
    const [before, asked] = [await fingerprint(b), llm.seen.length];
    for (const { name, method, c, path } of cases.filter((k) => k.c.names)) {
      for (const [who, answer] of [
        ["owner", await a.owner.send(method, a.at + path(b), c.body?.(b))],
        ["key", await withKey(a.key, method, path(b), c.body?.(b))],
      ] as const) expect(`${name}, ${who}: ${answer.status}`, JSON.stringify(answer.body)).toBe(`${name}, ${who}: 404`);
    }
    expect(await fingerprint(b)).toEqual(before);
    expect(llm.seen.length).toBe(asked);
  });

  it("doesn't read an organisation from a body, a header or a query", async () => {
    const forged = { orgId: b.orgId, org_id: b.orgId, organization: b.slug, workspaceId: b.workspaceId, workspace: b.workspaceId, tenant: b.orgId, userId: b.ownerId, role: "owner" };
    const headers = { "x-org-id": b.orgId, "x-organization": b.slug, "x-workspace-id": b.workspaceId, "x-tenant-id": b.orgId, "x-user-id": b.ownerId, "x-original-url": `${b.at}/documents`, "x-forwarded-prefix": `/o/${b.slug}/w/main` };
    const query = `?${new URLSearchParams(forged)}`;
    const before = await fingerprint(b);
    for (const path of ["/documents", "/obligations", "/records", "/admin/audit"]) {
      const [plain, tricked] = [await a.owner.get(a.at + path), await a.owner.send("GET", a.at + path + query.replace(/&?userId=[^&]*/, ""), undefined, headers)];
      expect(tricked.status).toBe(200);
      expect(tricked.body, path).toEqual(plain.body);
      expect((await withKey(a.key, "GET", path, undefined, headers)).body).toEqual((await withKey(a.key, "GET", path)).body);
    }
    for (const answer of [await a.owner.send("POST", `${a.at}/ask${query}`, { question: QUESTION, fresh: true, ...forged }, headers), await withKey(a.key, "POST", `/ask${query}`, { question: QUESTION, fresh: true, ...forged }, headers)]) {
      expect(answer.body).toMatchObject({ status: "answered", answer: says(a) });
    }
    expect((await team.viewer.browser.send("POST", `${a.at}/admin/reindex${query}`, forged, headers)).status).toBe(403);
    expect(await fingerprint(b)).toEqual(before);
  });

  it("never gives one organisation's text to the model for another, also when both ask at once", async () => {
    llm.seen = [];
    const answers = await Promise.all(Array.from({ length: 24 }, (_, i) => ask((i % 2 ? a : b).owner, (i % 2 ? a : b).at, { fresh: true })));
    answers.forEach((x, i) => expect(x.body.answer).toBe(says(i % 2 ? a : b)));
    expect(llm.seen).toHaveLength(24);
    for (const given of llm.seen) expect([/Acmefolk/.test(given), /Birchfolk/.test(given)].filter(Boolean)).toHaveLength(1);
  });

  it("repeats an earlier answer only where it was given", async () => {
    for (const o of [a, b, a, b]) expect((await ask(o.owner, o.at)).body).toMatchObject({ answer: says(o) });
    const asked = llm.seen.length;
    const [again, there] = [await ask(a.owner, a.at), await ask(b.owner, b.at)];
    expect([again.body.answer, there.body.answer, again.body.reused !== undefined, llm.seen.length]).toEqual([says(a), says(b), true, asked]);
    // The very same documents somewhere else: still a first question there. Otherwise it would show that somebody asked before.
    const twin = await organization(a.word, a.days);
    expect(llm.seen.length).toBeGreaterThan(asked);
    const first = await ask(twin.owner, twin.at, { question: "How many days of leave?" });
    expect((await ask(a.owner, a.at, { question: "How many days of leave?" })).body).toMatchObject({ answer: says(a) });
    expect([first.body.reused, (await ask(a.owner, a.at, { question: "How many days of leave?" })).body.reused !== undefined]).toEqual([undefined, true]);
    const [mine, theirs] = await Promise.all([a, twin].map(async (o) => (await ask(o.owner, o.at)).body.reused.traceId));
    expect(mine).not.toBe(theirs);
  });

  it("streams an answer at the organisation's address too", async () => {
    const { status, body } = await a.owner.send("POST", `${a.at}/ask`, { question: QUESTION, fresh: true }, { accept: "application/x-ndjson" });
    const events = (body as string).trim().split("\n").map((l) => JSON.parse(l));
    expect([status, events.map((e) => e.event), events.at(-1).result.answer]).toEqual([200, ["passages", "result"], says(a)]);
  });

  it("holds each role to its permissions on every route, signed in and with a key", async () => {
    const keys = { admin: await keyFor(a, a.ownerId, "admin"), member: await keyFor(a, a.ownerId, "member"), viewer: await keyFor(a, a.ownerId, "viewer") };
    for (const r of workspaceRoutes) {
      const path = r.path.replace(":id", "00000000-0000-4000-8000-000000000000");
      for (const role of ROLES) {
        const allowed = can({ role, operator: false }, r.permission);
        const answers = [await team[role].browser.send(r.method, a.at + path), ...(role === "owner" ? [] : [await withKey(keys[role], r.method, path), await withKey(keys[role], r.method, a.at + path)])];
        for (const { status } of answers) {
          expect(`${role} ${r.method} ${r.path} refused: ${status === 403}`).toBe(`${role} ${r.method} ${r.path} refused: ${!allowed}`);
          expect([401, 405, 500, 503]).not.toContain(status);
        }
      }
    }
    await finished(a);
  });

  it("needs a key on the short addresses, whoever is signed in", async () => {
    for (const { name, method, c, path } of cases) {
      for (const who of [a.owner, new Browser()]) expect(`${name} ${(await who.send(method, path(a), c.body?.(a))).status}`).toBe(`${name} 401`);
    }
  });

  it("doesn't have the installation's test sets, for anybody", async () => {
    for (const path of ["/admin/evals", "/admin/evals/x", `${a.at}/admin/evals`, `${a.at}/admin/evals/x`, `${a.at}/health`]) {
      expect((await a.owner.get(path)).status, path).toBe(404);
      expect((await withKey(a.key, "GET", path)).status, path).toBe(404);
    }
  });

  it("keeps the rules for requests from other websites and for the second factor", async () => {
    for (const { name, method, c, path } of cases.filter((k) => k.method !== "GET")) {
      for (const origin of ["https://evil.example", undefined]) {
        expect(`${name} ${(await a.owner.send(method, a.at + path(a), c.body?.(a), { origin })).status}`).toBe(`${name} 403`);
      }
    }
    const careless = await person("careless");
    await join_(a, careless.id, "admin");
    expect((await careless.browser.get(`${a.at}/documents`)).body).toMatchObject({ code: "SECOND_FACTOR_NEEDED" });
  });

  it("separates workspaces of one organisation, and shows a restricted one only to those in it", async () => {
    const [board] = await db.withTenant(a, (tx) => tx.query<{ id: string }>("INSERT INTO katodoc.workspaces (org_id, slug, name, access) VALUES ($1, 'board', 'Board', 'restricted') RETURNING id", [a.orgId]));
    const at = `/o/${a.slug}/w/board`;
    expect((await a.owner.get(`${at}/documents`)).body).toMatchObject({ files: [], archived: [] }); // empty, not an error
    await a.owner.send("POST", `${at}/admin/documents?filename=policies/leave.md`, Buffer.from("# Leave\n\nEmployees of Boardfolk get 90 days of leave."));
    expect((await ask(a.owner, at)).body.answer).toBe("Employees of Boardfolk get 90 days of leave.");
    expect((await ask(a.owner, a.at, { fresh: true })).body.answer).toBe(says(a));

    const nowhere = (await team.member.browser.get(`/o/${a.slug}/w/nowhere/documents`)).body;
    for (const { name, method, c, path } of cases) {
      const seen = await team.member.browser.send(method, at + path(a), c.body?.(a));
      expect([name, seen.status, seen.body]).toEqual([name, 404, nowhere]);
      expect(`${name} ${(await withKey(a.key, method, at + path(a), c.body?.(a))).status}`).toBe(`${name} 404`); // a key of "main"
    }
    const boardKey = await keyFor(a, a.ownerId, "admin", "board");
    expect((await withKey(boardKey, "POST", "/ask", { question: QUESTION })).body.answer).toContain("Boardfolk");
    expect((await withKey(boardKey, "GET", `${a.at}/documents`)).status).toBe(404);
    // A record saved in one workspace isn't in the other, for the same person.
    expect((await a.owner.get(`${at}/records/${a.record}`)).status).toBe(404);
    await db.withTenant(a, (tx) => tx.query("INSERT INTO katodoc.workspace_members (org_id, workspace_id, user_id) VALUES ($1, $2, $3)", [a.orgId, board!.id, team.member.id]));
    expect((await team.member.browser.get(`${at}/documents`)).status).toBe(200);
  });

  it("gives somebody who is in two organisations their role and their records in each", async () => {
    const both = await person("both", true);
    const mine = await organization("Elmfolk", 15, both);
    await join_(a, both.id, "viewer");
    expect((await both.browser.get("/me")).body.organizations.map((o: any) => o.role).sort()).toEqual(["owner", "viewer"]);
    expect((await ask(both.browser, a.at)).body.answer).toBe(says(a));
    expect((await ask(both.browser, mine.at)).body.answer).toBe(says(mine));
    expect((await both.browser.send("POST", `${a.at}/admin/documents?filename=x.md`, text(mine))).status).toBe(403);
    await db.withTenant(a, (tx) => tx.query("UPDATE katodoc.memberships SET role = 'member' WHERE user_id = $1", [both.id]));
    expect((await both.browser.get(`${a.at}/records`)).body).toEqual({ records: [] });
    expect((await both.browser.get(`${mine.at}/records`)).body.records).toHaveLength(1);
    expect((await both.browser.get(`${a.at}/records/${mine.record}`)).status).toBe(404);
    // A colleague's record isn't theirs either.
    expect((await team.admin.browser.get(`${a.at}/records/${a.record}`)).status).toBe(404);
  });

  it("is over at once for a removed member and a revoked key", async () => {
    const guest = await person("guest");
    await join_(b, guest.id, "member");
    const key = await keyFor(b, b.ownerId, "member");
    expect([(await guest.browser.get(`${b.at}/documents`)).status, (await withKey(key, "GET", "/documents")).status]).toEqual([200, 200]);
    await db.withTenant(b, async (tx) => {
      await tx.query("DELETE FROM katodoc.memberships WHERE user_id = $1", [guest.id]);
      await tx.query("UPDATE katodoc.api_keys SET revoked_at = now() WHERE label = 'member key'");
    });
    expect([(await guest.browser.get(`${b.at}/documents`)).status, (await ask(guest.browser, b.at)).status, (await withKey(key, "GET", "/documents")).status]).toEqual([404, 404, 401]);
  });

  it("limits what a request may bring", async () => {
    expect((await a.owner.send("POST", `${a.at}/admin/documents?filename=big.md`, Buffer.alloc(200_001, "a"))).status).toBe(413);
    expect((await a.owner.send("POST", `${a.at}/extract`, { kind: "policy", text: "Doors are locked. ".repeat(2000) })).status).toBe(200); // over the 16 KB for accounts
  });

  it("writes nothing readable: no text, question or file name in the files, the database's keys or the server's log", async () => {
    const files = await filesOf();
    expect(files.length).toBeGreaterThan(20);
    for (const f of files) {
      expect(f.path).toMatch(/\.kdoc$/);
      expect(f.path.slice(root.length)).not.toMatch(/leave|folk/i);
      for (const word of ["folk", "days of leave", QUESTION, "leave.md", "Give leave"]) expect(f.bytes.includes(word), f.path).toBe(false);
    }
    expect(logs.length).toBeGreaterThan(100);
    expect(logs.join("\n")).not.toMatch(/folk|days of leave|leave\.md|@example\.com/);
    for (const row of await admin<{ wrapped: string }>("SELECT wrapped FROM katodoc.org_keys")) expect(Buffer.from(row.wrapped, "base64").length).toBeGreaterThan(32);
  });

  it("closes and opens workspaces without mixing them up", async () => {
    await start({ open: 1 });
    for (const o of [a, b, a, b]) expect((await ask(o.owner, o.at, { fresh: true })).body.answer).toBe(says(o));
    const together = await Promise.all([a, b, a, b, a, b].map((o) => o.owner.get(`${o.at}/documents`)));
    together.forEach((x, i) => expect(JSON.stringify(x.body)).toContain((i % 2 ? b : a).word));
    await start();
  });

  it("doesn't open a file, or a key, that was copied from another organisation", async () => {
    const c = await organization("Firfolk", 17);
    const index = (o: Org) => filesOf(o).then((all) => all.find((f) => /\/index-[0-9a-f]+\.kdoc$/.test(f.path))!.path);
    const [from, to] = [await index(a), await index(c)];
    await copyFile(to, `${to}.kept`);
    await copyFile(from, to);
    await start();
    logs.length = 0;
    for (const answer of [await c.owner.get(`${c.at}/documents`), await ask(c.owner, c.at)]) {
      expect(answer.status).toBe(500);
      expect(JSON.stringify(answer.body)).not.toMatch(/Acmefolk|kdoc|workspaces/);
    }
    expect(logs.join("\n")).toMatch(/can't be opened/); // the reason is where the operator finds it
    await rename(`${to}.kept`, to);
    expect((await ask(c.owner, c.at)).body.answer).toBe(says(c));

    const [own] = await admin<{ wrapped: string }>("SELECT wrapped FROM katodoc.org_keys WHERE org_id = $1", [c.orgId]);
    await admin("UPDATE katodoc.org_keys SET wrapped = (SELECT wrapped FROM katodoc.org_keys WHERE org_id = $2) WHERE org_id = $1", [c.orgId, a.orgId]);
    await start();
    expect((await c.owner.get(`${c.at}/documents`)).status).toBe(500);
    await admin("UPDATE katodoc.org_keys SET wrapped = $2 WHERE org_id = $1", [c.orgId, own!.wrapped]);
    expect((await c.owner.get(`${c.at}/documents`)).status).toBe(200);
  });

  describe("an organisation's data key", () => {
    const fresh = async () => {
      const ref = await createOrganization(db, { slug: `org-${++count}`, name: "K", ownerId: outsider.id }, operator);
      const folder = join(root, ref.orgId);
      return { ...ref, folder, load: (m = master) => orgDataKeys(db, ref.orgId, folder, m) };
    };
    it("is made once, also when many ask at the same moment, and noted in the security log", async () => {
      const o = await fresh();
      const all = await Promise.all(Array.from({ length: 8 }, () => o.load()));
      expect(new Set(all.map((k) => k.current.key.toString("hex"))).size).toBe(1);
      expect(await admin("SELECT version FROM katodoc.org_keys WHERE org_id = $1", [o.orgId])).toHaveLength(1);
      expect(await admin("SELECT 1 FROM katodoc.audit_logs WHERE org_id = $1 AND action = 'data_key.create'", [o.orgId])).toHaveLength(1);
      const [first] = await admin<{ wrapped: string }>("SELECT wrapped FROM katodoc.org_keys WHERE org_id = $1", [o.orgId]);
      expect(Buffer.from(first!.wrapped, "base64").includes(all[0]!.current.key)).toBe(false);
    });
    it("isn't made again when files or keys are missing: that would hide the loss", async () => {
      const o = await fresh();
      await o.load();
      await writeFile(join(o.folder, "something"), "x");
      await admin("DELETE FROM katodoc.org_keys WHERE org_id = $1", [o.orgId]);
      await expect(o.load()).rejects.toThrow(/not in the database/);
      const p = await fresh();
      await p.load();
      await rm(p.folder, { recursive: true });
      await expect(p.load()).rejects.toThrow(/folder .* is missing/);
      expect(await admin("SELECT version FROM katodoc.org_keys WHERE org_id = ANY($1)", [[o.orgId, p.orgId]])).toHaveLength(1);
    });
    it("needs the master key it was made with", async () => {
      const o = await fresh();
      await o.load();
      await createMasterKeyFile(join(dir, `other-${count}.key`));
      await expect(o.load(await fileKeyProvider(join(dir, `other-${count}.key`)))).rejects.toThrow(/not the master key/);
    });
  });

  it("tells clients that something is wrong, and only the operator what", async () => {
    const secret = "Ollama doesn't answer at http://10.1.2.3:11434 (OLLAMA_HOST)";
    logs.length = 0;
    try {
      for (const broken of [new AppError("LLM_UNAVAILABLE", secret), new AppError("LLM_AUTH", secret), new Error(secret)]) {
        llm.broken = broken;
        const answers = [await ask(a.owner, a.at, { fresh: true }), await a.owner.post(`${a.at}/extract`, { kind: "policy", text: "Doors are locked." })];
        for (const { status, body } of answers) {
          expect(status).toBeGreaterThanOrEqual(500);
          expect(body.message).toMatch(/^(The model can't be used right now\. If this goes on, tell|Something is wrong on the server\. Tell) whoever runs KatoDoc\.$/);
        }
      }
    } finally {
      llm.broken = undefined;
    }
    expect(JSON.stringify((await a.owner.get(`${a.at}/admin/audit`)).body)).not.toContain("10.1.2.3");
    expect(logs.join("\n")).toContain("10.1.2.3");
  });

  it("deletes what is past its time once a workspace is used", async () => {
    await start({ env: { AUDIT_RETENTION_DAYS: "30" } });
    const ref = await createOrganization(db, { slug: `org-${++count}`, name: "R", ownerId: b.ownerId }, operator);
    const at = `/o/org-${count}/w/main`;
    expect((await ask(b.owner, at)).body.status).toBe("insufficient_context"); // an empty workspace answers, without the model
    const auditFiles = async () => (await filesOf(ref)).filter((f) => /\/audit-/.test(f.path)).length;
    expect(await auditFiles()).toBe(1);
    vi.useFakeTimers({ now: Date.now() + 40 * 86_400_000, toFake: ["Date"] });
    try {
      // The session has ended by then; a key made for that day hasn't.
      const [key] = [await keyFor(ref, b.ownerId, "viewer")];
      await admin("UPDATE katodoc.api_keys SET expires_at = NULL WHERE org_id = $1", [ref.orgId]);
      expect((await withKey(key!, "GET", "/documents")).status).toBe(200);
      await vi.waitFor(async () => expect(await auditFiles()).toBe(0));
    } finally {
      vi.useRealTimers();
    }
    await start();
  });

  it("lets only one server use a database, and takes its place back after the connection broke", async () => {
    const [one, two] = [openDatabase(config.databaseUrl, { log }), openDatabase(config.databaseUrl, { log })];
    const lost = vi.fn();
    const drop = () => admin("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'katodoc server'");
    const holders = async () => (await admin("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted")).length;
    try {
      await one.claim(lost);
      await expect(two.claim(() => {})).rejects.toThrow(/Another KatoDoc server/);
      await drop();
      await vi.waitFor(async () => expect(await holders()).toBe(1), { timeout: 5000 });
      await expect(two.claim(() => {})).rejects.toThrow(/Another KatoDoc server/);
      expect(lost).not.toHaveBeenCalled();
      await one.close();
      await two.claim(() => {}); // free again
    } finally {
      await one.close().catch(() => {});
      await two.close();
    }
  });
});
