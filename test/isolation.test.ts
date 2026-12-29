/**
 * Several organisations in one server: nobody gets at another one's documents, answers or records. Every route in
 * server/routes/ is tried from outside; a route without a case below fails the first test.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { type Accounts, openAccounts } from "../server/auth/accounts";
import { Attempts } from "../server/auth/attempts";
import type { AccountsConfig } from "../server/auth/config";
import { authRoutes } from "../server/auth/routes";
import { createAccountsHandler, workspaceRoutes } from "../server/auth/handler";
import { Limiter } from "../server/limiter";
import { routes } from "../server/routes";
import { openHousekeeping } from "../server/housekeeping";
import { openWorkspaces } from "../server/workspaces";
import { openExports } from "../src/tenancy/exports";
import { loadConfig } from "../src/config";
import { createMasterKeyFile, fileKeyProvider, type KeyProvider } from "../src/crypto/keyProvider";
import { type Database, openDatabase } from "../src/db/database";
import { migrate } from "../src/db/migrate";
import { LocalHashEmbedder } from "../src/embeddings/local";
import { AppError } from "../src/errors";
import type { FileScanner } from "../src/ingest/scan";
import type { StructuredLlm, StructuredRequest, StructuredResponse } from "../src/llm/structuredLlm";
import { createKey } from "../src/tenancy/apiKeys";
import type { WorkspaceRef } from "../src/tenancy/context";
import { createOrganization } from "../src/tenancy/organizations";
import { orgDataKeys } from "../src/tenancy/orgKeys";
import { can, readsEveryDocument, type Role, ROLES } from "../src/tenancy/permissions";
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
  /** Answers wait for this. */
  hold: Promise<void> | undefined;
  async generate<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    const text = req.messages.map((m) => m.content).join("\n");
    this.seen.push(text);
    if (this.broken) throw this.broken;
    await new Promise((r) => setTimeout(r, 5));
    await this.hold;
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
  /** Where its owner can get the original file, for a minute. */
  link: string;
}
/** What a request needs that belongs to one organisation. */
type Own = Pick<Org, "word" | "days" | "record" | "line" | "link">;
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
  "GET /status": {},
  "GET /documents": {},
  "POST /documents/link": { body: (o) => ({ source: source(o) }), names: true },
  "GET /documents/file": { query: (o) => ({ link: o.link }), names: true },
  "GET /admin/documents/access": { query: (o) => ({ source: source(o) }), names: true },
  "POST /admin/documents/access": { body: (o) => ({ source: source(o), access: "restricted", readers: [] }), names: true },
  "POST /admin/redaction": { body: () => ({ personal: false }) },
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
  let housekeeping: ReturnType<typeof openHousekeeping>;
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
  async function start(opts: { env?: Record<string, string>; open?: number; atOnce?: number; scanner?: FileScanner; embedder?: LocalHashEmbedder } = {}) {
    await stop();
    const app = loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local", MASTER_KEY_FILE: join(dir, "master.key"), ...opts.env });
    const limiter = new Limiter(opts.atOnce ?? 4, 200);
    const workspaces = openWorkspaces({ config: { app, root, open: opts.open ?? 10 }, db, master, embedder: opts.embedder ?? new LocalHashEmbedder(), llm, ...(opts.scanner && { scanner: opts.scanner }), limiter, log });
    const exports = openExports({ db, root, master, workspaces, log });
    housekeeping = openHousekeeping({ db, root, app, workspaces, exports, mailer: { send: async () => {} }, removeExpired: async () => {}, log });
    server = createServer(createAccountsHandler({
      db, accounts, mailer: { send: async () => {} }, attempts: new Attempts(), publicUrl: SITE, site: config, log, root, workspaces, exports, orgLimits: {}, serverKeeps: { questions: 365, records: 0 },
      shared: { server: { maxBodyBytes: 200_000, maxBatchFiles: 5, llmConcurrency: 4, maxQueue: 200 }, limiter, log, checkLlm: async () => true },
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
    const o = { ...ref, slug, word, days, at: `/o/${slug}/w/main`, owner: owner.browser, ownerId: owner.id, key: await keyFor(ref, owner.id, "admin"), record: "", line: "", link: "" };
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
    o.link = await linkTo(o.owner, o.at, source(o));
  }
  const linkTo = async (b: AnyBrowser, at: string, file: string): Promise<string> => {
    const { status, body } = await b.post(`${at}/documents/link`, { source: file });
    expect(status, JSON.stringify(body)).toBe(200);
    return new URLSearchParams(body.path.split("?")[1]).get("link")!;
  };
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
      // The saved record and the link are their owner's, and so not the key's.
      const personal = /^\/(records\/|documents\/file)/.test(path(d));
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

  it("opens a new workspace with files of its own, and closes it at once to whoever is taken off its list", async () => {
    const people = (...ids: string[]) => ({ name: "Matter", access: "restricted", people: ids });
    const made = await a.owner.post(`/o/${a.slug}/workspaces`, people(team.member.id));
    expect(made.body).toEqual({ address: "matter", name: "Matter" });
    const at = `/o/${a.slug}/w/matter`;
    const mia = team.member.browser;
    expect((await mia.get(`${at}/documents`)).body).toMatchObject({ files: [] });
    expect((await a.owner.send("POST", `${at}/admin/documents?filename=policies/leave.md`, Buffer.from("# Leave\n\nEmployees of Matterfolk get 70 days of leave."))).status).toBe(200);
    expect((await ask(mia, at)).body.answer).toBe("Employees of Matterfolk get 70 days of leave.");
    expect((await ask(mia, a.at, { fresh: true })).body.answer).toBe(says(a));
    const link = await linkTo(mia, at, "policies/leave.md");
    const viewer = team.viewer.browser;
    const nowhere = (await viewer.get(`/o/${a.slug}/w/nowhere/documents`)).body;
    expect((await viewer.get(`${at}/documents`)).body).toEqual(nowhere);

    expect((await a.owner.post(`/o/${a.slug}/workspaces/matter`, people(team.viewer.id))).status).toBe(200);
    for (const answer of [await mia.get(`${at}/documents`), await ask(mia, at), await mia.get(`${at}/documents/file?link=${link}`)]) expect([answer.status, answer.body]).toEqual([404, nowhere]);
    expect((await ask(viewer, at)).body.answer).toBe("Employees of Matterfolk get 70 days of leave.");
    expect((await mia.get(`${a.at}/documents`)).status).toBe(200);
  });

  describe("restricted documents", () => {
    const SECRET = "board/pay.md";
    const secretText = (days = 99) => Buffer.from(`# Pay\n\nEmployees of Secretfolk get ${days} days of leave. Ask pay@example.org.`);
    const OPEN = "Employees of Openfolk get 20 days of leave.";
    let o: { slug: string; at: string; orgId: string; workspaceId: string; owner: AnyBrowser; ownerId: string };
    const staff = {} as Record<"admin" | "member" | "colleague" | "viewer", { id: string; browser: AnyBrowser }>;
    let keys: Record<"admin" | "member" | "viewer", string>;
    const upload = (file: string, bytes: Buffer, more = "") => o.owner.send("POST", `${o.at}/admin/documents?filename=${encodeURIComponent(file)}${more}`, bytes);
    const allow = async (...readers: string[]) => {
      const a = await o.owner.post(`${o.at}/admin/documents/access`, { source: SECRET, access: "restricted", readers });
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      return a.body;
    };
    const events = async (action: string) => admin<{ actor: string; type: string; ip: string | null }>("SELECT actor_id AS actor, actor_type AS type, host(ip) AS ip FROM katodoc.audit_logs WHERE org_id = $1 AND action = $2 ORDER BY seq", [o.orgId, action]);

    let owner: { id: string; browser: AnyBrowser };
    beforeAll(async () => {
      [owner, staff.admin, staff.member, staff.colleague, staff.viewer] = await Promise.all([person("owner", true), person("admin", true), person("member"), person("colleague"), person("viewer")]);
    });
    beforeEach(async () => {
      await start();
      const slug = `org-${++count}`;
      const ref = await createOrganization(db, { slug, name: "Restricted", ownerId: owner.id }, operator);
      o = { ...ref, slug, at: `/o/${slug}/w/main`, owner: owner.browser, ownerId: owner.id };
      for (const [role, who] of [["admin", staff.admin], ["member", staff.member], ["member", staff.colleague], ["viewer", staff.viewer]] as const) await join_(o, who.id, role);
      keys = { admin: await keyFor(o, o.ownerId, "admin"), member: await keyFor(o, o.ownerId, "member"), viewer: await keyFor(o, o.ownerId, "viewer") };
      expect((await upload("policies/leave.md", Buffer.from(`# Leave\n\n${OPEN}`))).status).toBe(200);
      const made = await upload(SECRET, secretText(), "&access=restricted");
      expect([made.status, made.body.indexed]).toEqual([200, true]);
      llm.seen = [];
    });

    /** Every way there is to see something of a document, for one caller. */
    async function traces(send: (method: string, path: string, body?: unknown) => Promise<Answer>, extracts: boolean) {
      const gone = (await send("POST", "/documents/link", { source: "board/none.md" })).body;
      const byName = [await send("POST", "/documents/link", { source: SECRET }), ...(extracts ? [await send("POST", "/extract/batch", { ...RECORD, files: [{ source: SECRET }] })] : [])];
      for (const { status, body } of byName) expect([status, body]).toEqual([404, { ...gone, message: gone.message.replace("none", "pay") }]);
      const now = (await send("GET", "/status")).body;
      expect([now.index.documents, now.samples]).toEqual([1, null]);
      const lists = [await send("GET", "/documents"), await send("GET", "/obligations"), await send("GET", "/obligations?format=csv"), ...(extracts ? [await send("GET", "/records"), await send("GET", "/records?format=csv")] : [])];
      const answers = [await send("POST", "/ask", { question: QUESTION }), await send("POST", "/ask", { question: QUESTION, fresh: true }), await send("POST", "/ask", { question: "Who is Secretfolk?" })];
      for (const a of [...lists, ...answers]) expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(answers[0]!.body.answer).toBe(OPEN);
      return JSON.stringify([...lists, ...answers.map((a) => ({ ...a, body: { ...a.body, question: "" } }))].map((a) => a.body));
    }
    const HIDDEN = /Secretfolk|pay\.md|board|99 days|"total"/;

    it("show nothing of themselves to anybody who isn't on the list, on no route, and never reach the model for them", async () => {
      await o.owner.post(`${o.at}/admin/obligations`);
      await finished(o);
      expect((await ask(o.owner, o.at)).body.retrieved.map((r: any) => r.source)).toContain(SECRET); // answered before: must not be repeated to others
      llm.seen = [];
      const callers: [string, (m: string, p: string, b?: unknown) => Promise<Answer>, boolean][] = [
        ["member", (m, p, b) => staff.member.browser.send(m, o.at + p, b), true],
        ["viewer", (m, p, b) => staff.viewer.browser.send(m, o.at + p, b), false],
        ["member key", (m, p, b) => withKey(keys.member, m, p, b), true],
        ["viewer key", (m, p, b) => withKey(keys.viewer, m, o.at + p, b), false],
      ];
      for (const [who, send, extracts] of callers) expect(await traces(send, extracts), who).not.toMatch(HIDDEN);
      expect(llm.seen.length).toBeGreaterThan(3);
      expect(llm.seen.join("\n")).not.toMatch(/Secretfolk/);
      for (const all of [await staff.admin.browser.get(`${o.at}/documents`), await withKey(keys.admin, "GET", "/documents")]) {
        expect(all.body.files.map((f: any) => [f.source, f.access])).toEqual([[SECRET, "restricted"], ["policies/leave.md", "workspace"]]);
      }
      // And with nothing else there, it looks as if there were nothing.
      const status = async (b: AnyBrowser) => { const { body } = await b.get(`${o.at}/status`); return [body.index.documents, body.samples]; };
      expect(await status(o.owner)).toEqual([2, null]);
      expect((await o.owner.del(`${o.at}/admin/documents?source=policies/leave.md`)).status).toBe(200);
      expect(await status(staff.member.browser)).toEqual([0, null]);
      expect((await o.owner.del(`${o.at}/admin/documents?source=${SECRET}`)).status).toBe(200);
      expect([await status(o.owner), await status(staff.member.browser)]).toEqual([[0, { state: "available", count: 9 }], [0, null]]);
    });

    it("make a difference for answers used again: neither the longer nor the shorter one goes to the other person", async () => {
      const [short, long] = [() => ask(staff.member.browser, o.at), () => ask(o.owner, o.at)];
      expect((await short()).body.retrieved).toHaveLength(1);
      const whole = (await long()).body;
      expect([whole.retrieved.length, whole.reused]).toEqual([2, undefined]);
      const again = [(await short()).body, (await long()).body, (await ask(staff.viewer.browser, o.at)).body];
      expect(again.map((a) => [a.retrieved.length, a.reused !== undefined])).toEqual([[1, true], [2, true], [1, true]]);
      expect(llm.seen).toHaveLength(2);
    });

    it("open to the people on the list, and close again at once, with what those people saved from them", async () => {
      const { browser, id } = staff.member;
      expect(await allow(id)).toMatchObject({ access: "restricted", readers: [{ id }] });
      expect((await browser.get(`${o.at}/documents`)).body.files).toHaveLength(2);
      const saved = (await browser.post(`${o.at}/extract/batch`, { ...RECORD, files: [{ source: SECRET }, { source: "policies/leave.md" }] })).body.items;
      expect(saved.map((i: any) => i.result.status)).toEqual(["ok", "ok"]);
      expect((await ask(browser, o.at)).body.retrieved).toHaveLength(2);
      expect((await ask(o.owner, o.at)).body.reused).toBeDefined(); // both may read the same
      expect((await ask(staff.colleague.browser, o.at)).body.retrieved).toHaveLength(1);
      await o.owner.post(`${o.at}/admin/obligations`);
      await finished(o);
      expect((await browser.get(`${o.at}/obligations`)).body.documents).toHaveLength(2);

      await allow();
      const [own, at] = [saved[0].id, `${o.at}/records/${saved[0].id}`];
      expect(await traces((m, p, b) => browser.send(m, o.at + p, b), true)).not.toMatch(HIDDEN);
      expect((await browser.get(`${o.at}/records`)).body.records.map((r: any) => r.id)).toEqual([saved[1].id]);
      for (const a of [await browser.get(at), await browser.del(at), await browser.post(`${at}/changes`, { field: "days", value: 1 }), await browser.del(`${at}/changes?field=days`)]) expect(a.status).toBe(404);
      await allow(id);
      expect((await browser.get(at)).body.id).toBe(own); // nothing was lost
      await o.owner.post(`${o.at}/admin/documents/access`, { source: SECRET, access: "workspace" });
      expect((await staff.viewer.browser.get(`${o.at}/documents`)).body.files).toHaveLength(2);
      expect((await events("document.restrict")).map((e) => [e.actor, e.type, e.ip])).toEqual(Array(3).fill([o.ownerId, "user", "198.51.100.7"]));
      expect(await events("document.open")).toHaveLength(1);
    });

    it("stay out of an answer that was waiting for the model when they were closed", async () => {
      await start({ atOnce: 1 });
      await allow(staff.member.id);
      let release!: () => void;
      llm.hold = new Promise((r) => (release = r));
      try {
        const first = ask(o.owner, o.at, { fresh: true });
        await vi.waitFor(() => expect(llm.seen).toHaveLength(1));
        const waiting = ask(staff.member.browser, o.at, { question: "How many days of leave, please?" });
        await new Promise((r) => setTimeout(r, 200)); // it is in the queue by now
        await allow();
        release();
        await first;
        expect((await waiting).body.answer).toBe(OPEN);
        expect(llm.seen).toHaveLength(2);
        expect(llm.seen[1]).not.toContain("Secretfolk");
      } finally {
        release();
        llm.hold = undefined;
      }
    });

    it("aren't opened by a new version, the archive or a missing entry, only by somebody who opens them", async () => {
      const seen = async () => {
        const { files, archived, notIndexed } = (await staff.member.browser.get(`${o.at}/documents`)).body;
        return [...files, ...archived, ...notIndexed].map((f: any) => f.source);
      };
      expect((await upload(SECRET, secretText(98))).status).toBe(200);
      expect((await upload(SECRET, secretText(97), "&access=workspace")).status).toBe(400);
      expect(await seen()).toEqual(["policies/leave.md"]);
      expect((await o.owner.post(`${o.at}/admin/documents/archive`, { source: SECRET })).status).toBe(200);
      expect(await seen()).toEqual(["policies/leave.md"]);
      expect((await o.owner.get(`${o.at}/documents`)).body.archived).toMatchObject([{ source: SECRET, access: "restricted" }]);
      expect((await o.owner.post(`${o.at}/admin/documents/restore`, { source: SECRET })).status).toBe(200);
      expect(await seen()).toEqual(["policies/leave.md"]);
      // An open document whose new version is restricted closes.
      expect((await upload("policies/leave.md", Buffer.from(`# Leave\n\n${OPEN} New.`), "&access=restricted")).status).toBe(200);
      expect(await seen()).toEqual([]);
      // As after putting back an older copy of the database: unknown is closed, not open.
      await admin("DELETE FROM katodoc.documents WHERE org_id = $1", [o.orgId]);
      expect(await seen()).toEqual([]);
      expect((await o.owner.get(`${o.at}/documents`)).body.files.map((f: any) => f.access)).toEqual(["restricted", "restricted"]);
      await o.owner.post(`${o.at}/admin/documents/access`, { source: "policies/leave.md", access: "workspace" });
      expect(await seen()).toEqual(["policies/leave.md"]);
    });

    it("leave no entry behind when they are deleted", async () => {
      await allow(staff.member.id);
      expect((await o.owner.del(`${o.at}/admin/documents?source=${SECRET}`)).status).toBe(200);
      expect(await admin("SELECT source FROM katodoc.documents WHERE org_id = $1", [o.orgId])).toEqual([{ source: "policies/leave.md" }]);
      expect(await admin("SELECT 1 FROM katodoc.document_grants WHERE org_id = $1", [o.orgId])).toEqual([]);
      expect([(await events("document.upload")).length, (await events("document.delete")).length]).toEqual([2, 1]);
    });

    it("take only members of the organisation as readers, or change nothing", async () => {
      await allow(staff.member.id);
      for (const readers of [[b.ownerId], [staff.colleague.id, "nobody"], [keys.member]]) {
        expect((await o.owner.post(`${o.at}/admin/documents/access`, { source: SECRET, access: "restricted", readers })).body).toMatchObject({ code: "INPUT" });
      }
      for (const body of [{ source: SECRET, access: "restricted" }, { source: SECRET, access: "workspace", readers: [] }, { source: SECRET, access: "public" }, { source: SECRET }]) {
        expect((await o.owner.post(`${o.at}/admin/documents/access`, body)).status).toBe(400);
      }
      expect((await o.owner.get(`${o.at}/admin/documents/access?source=${SECRET}`)).body.readers.map((r: any) => r.id)).toEqual([staff.member.id]);
      // Whoever leaves is off the list, also when they come back.
      await db.withTenant(o, (tx) => tx.query("DELETE FROM katodoc.memberships WHERE org_id = $1 AND user_id = $2", [o.orgId, staff.member.id]));
      await join_(o, staff.member.id, "member");
      expect((await staff.member.browser.get(`${o.at}/documents`)).body.files).toHaveLength(1);
    });

    it("can be seen by every role that sees the log or the whole register", () => {
      for (const role of ROLES) for (const p of ["audit.read", "register.manage", "documents.manage"] as const) if (can({ role, operator: false }, p)) expect(readsEveryDocument(role), `${role} ${p}`).toBe(true);
      expect(ROLES.filter(readsEveryDocument)).toEqual(["owner", "admin"]);
    });

    it("say who uploaded each version and when", async () => {
      await withKey(keys.admin, "POST", `/admin/documents?filename=${SECRET}`, secretText(50));
      await withKey(keys.admin, "POST", `/admin/documents?filename=${SECRET}`, secretText(50)); // the same again: no new version
      const file = (await o.owner.get(`${o.at}/documents`)).body.files[0];
      expect(file).toMatchObject({ source: SECRET, version: 2, uploadedBy: "admin key", bytes: secretText(50).length, scan: null, previousVersions: [{ version: 1, uploadedBy: "owner" }] });
      expect(file.sha256).toBe(createHash("sha256").update(secretText(50)).digest("hex"));
      expect(Date.now() - Date.parse(file.uploadedAt)).toBeLessThan(60_000);
    });

    describe("the original file", () => {
      const get = (b: AnyBrowser, link: string, at = o.at) => b.get(`${at}/documents/file?link=${link}`);

      it("comes as it was uploaded, as a download, and is noted in the log", async () => {
        await allow(staff.member.id);
        const file = await get(staff.member.browser, await linkTo(staff.member.browser, o.at, SECRET));
        expect([file.status, file.body]).toEqual([200, secretText().toString()]);
        expect(file.headers).toMatchObject({ "content-type": "application/octet-stream", "content-disposition": `attachment; filename="pay.md"; filename*=UTF-8''pay.md`, "x-content-type-options": "nosniff", "cache-control": "no-store" });
        expect(await events("document.download")).toEqual([{ actor: staff.member.id, type: "user", ip: "198.51.100.7" }]);
        expect((await o.owner.get(`${o.at}/admin/audit?type=document`)).body.records[0]).toMatchObject({ action: "download", source: SECRET, userId: staff.member.id });
      });

      it("isn't given to anybody else, later, elsewhere, or for a changed link", async () => {
        await allow(staff.member.id, staff.colleague.id);
        const link = await linkTo(staff.member.browser, o.at, SECRET);
        expect(link).not.toMatch(/pay/);
        expect(Buffer.from(link, "base64url").toString("latin1")).not.toMatch(/pay|board/);
        expect((await get(new Browser(), link)).status).toBe(401);
        const flipped = Buffer.from(link, "base64url");
        flipped[flipped.length - 1]! ^= 1;
        const no = { status: "error", code: "NOT_FOUND", message: "This link has ended or isn't yours. Ask for a new one." };
        for (const a of [
          await get(staff.colleague.browser, link), await get(o.owner, link), await get(staff.member.browser, flipped.toString("base64url")), await get(staff.member.browser, ""), await get(staff.member.browser, "x".repeat(60)),
          await withKey(keys.admin, "GET", `/documents/file?link=${link}`),
        ]) expect([a.status, a.body]).toEqual([404, no]);
        vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });
        try {
          expect((await get(staff.member.browser, link)).body).toEqual(no);
        } finally {
          vi.useRealTimers();
        }
        expect((await get(staff.member.browser, link)).status).toBe(200);
        expect(await events("document.download")).toHaveLength(1);
      });

      it("needs the right to read at the moment of the download, and the version the link is for", async () => {
        await allow(staff.member.id);
        const [old, now] = [await linkTo(staff.member.browser, o.at, SECRET), await linkTo(o.owner, o.at, SECRET)];
        await allow();
        expect((await get(staff.member.browser, old)).status).toBe(404);
        await upload(SECRET, secretText(1));
        expect((await get(o.owner, now)).status).toBe(409);
        await o.owner.post(`${o.at}/admin/documents/archive`, { source: SECRET });
        expect((await get(o.owner, now)).status).toBe(404);
        expect(await events("document.download")).toEqual([]);
      });

      it("keeps a name with quotes, line ends or other letters inside the header", async () => {
        const name = `čaj "a"; x='1'.md`;
        expect((await upload(name, Buffer.from("# Tea\n\nTea is free."))).status).toBe(200);
        const { headers, status } = await get(o.owner, await linkTo(o.owner, o.at, name));
        expect([status, headers["content-disposition"]]).toEqual([200, `attachment; filename="_aj _a__ x__1_.md"; filename*=UTF-8''%C4%8Daj%20%22a%22%3B%20x%3D%271%27.md`]);
      });
    });

    it("keep personal data out of index, prompt and answers once a workspace asks for it", async () => {
      const shown = async () => { llm.seen = []; await ask(o.owner, o.at, { fresh: true }); return llm.seen.join(); };
      expect(await shown()).toContain("pay@example.org");
      expect((await staff.member.browser.post(`${o.at}/admin/redaction`, { personal: true })).status).toBe(403);
      expect((await o.owner.post(`${o.at}/admin/redaction`, { personal: true })).body).toMatchObject({ redaction: { secrets: true, personal: true }, failures: 0 });
      expect(await shown()).toMatch(/Ask \[email address removed\]/);
      const list = (await o.owner.get(`${o.at}/documents`)).body;
      expect([list.redaction.personal, list.files[0].redacted, list.files[0].access, list.files[0].version]).toEqual([true, [{ kind: "email address", count: 1 }], "restricted", 1]);
      llm.seen = [];
      expect((await o.owner.post(`${o.at}/extract`, { kind: "policy", text: "Write to eva@example.org about doors." })).body.redacted).toEqual([{ kind: "email address", count: 1 }]);
      expect(llm.seen.join()).not.toContain("eva@");
      expect((await o.owner.get(`${o.at}/admin/documents/access?source=${SECRET}`)).body.access).toBe("restricted");
      expect((await get2(SECRET)).body).toContain("pay@example.org"); // the original file stays as it is
      await o.owner.post(`${o.at}/admin/redaction`, { personal: false });
      expect(await shown()).toContain("pay@example.org");
      expect([(await events("workspace.redact_personal")).length, (await events("workspace.keep_personal")).length]).toEqual([1, 1]);
    });
    const get2 = async (file: string) => o.owner.get(`${o.at}/documents/file?link=${await linkTo(o.owner, o.at, file)}`);

    it("refuse a file with malware before it is stored, and every new file while the scan isn't working", async () => {
      const scan = vi.fn(async (bytes: Buffer, file: string) => {
        if (bytes.includes("EICAR")) throw new AppError("MALWARE", `${file} was refused: the malware scan found Eicar.`);
        if (bytes.includes("down")) throw new AppError("SCAN_UNAVAILABLE", "clamd at 10.9.8.7 doesn't answer");
        return { by: "clamav", at: "2026-12-28T10:00:00.000Z" };
      });
      await start({ scanner: { name: "clamav", scan, check: async () => {} } });
      const [before, rows] = [(await filesOf(o)).filter((f) => /\/docs\//.test(f.path)).length, await admin("SELECT source FROM katodoc.documents WHERE org_id = $1 ORDER BY 1", [o.orgId])];
      expect(before).toBe(2);
      const bad = await upload("bad.md", Buffer.from("# Bad\n\nEICAR"));
      expect([bad.status, bad.body.code]).toEqual([422, "MALWARE"]);
      const later = await upload("later.md", Buffer.from("# Later\n\ndown"));
      expect([later.status, later.body.message]).toEqual([503, "Files can't be checked for malware right now, so none are accepted. Try again later."]);
      for (const word of ["EICAR", "down"]) {
        llm.seen = [];
        const a = await o.owner.post(`${o.at}/extract`, { kind: "policy", filename: "x.txt", base64: Buffer.from(word).toString("base64") });
        expect(a.status).toBe(word === "down" ? 503 : 422);
        expect(JSON.stringify(a.body)).not.toContain("10.9.8.7");
        expect(llm.seen).toEqual([]);
      }
      expect((await filesOf(o)).filter((f) => /\/docs\//.test(f.path))).toHaveLength(before);
      expect(await admin("SELECT source FROM katodoc.documents WHERE org_id = $1 ORDER BY 1", [o.orgId])).toEqual(rows);
      expect(logs.join()).toContain("10.9.8.7");
      // What was there before the scanner is scanned at the next indexing, and says so.
      expect((await o.owner.post(`${o.at}/admin/reindex`)).body).toMatchObject({ mode: "incremental", unchanged: 2 });
      const list = (await o.owner.get(`${o.at}/documents`)).body;
      expect([list.scanner, ...list.files.map((f: any) => f.scan?.by)]).toEqual(["clamav", "clamav", "clamav"]);
    });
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

  it("names the people behind decisions and questions, keys by their label, and nobody else", async () => {
    const line = async (o: Org) => (await o.owner.get(`${o.at}/obligations`)).body.documents.find((d: any) => d.source === source(o)).lines[0].id as string;
    const id = await line(a);
    const body = { source: source(a), id, verdict: "confirmed" };
    const done = await a.owner.post(`${a.at}/admin/obligations/review`, body);
    expect(done.body.people).toEqual({ [a.ownerId]: "owner" });
    const seen = await team.viewer.browser.get(`${a.at}/obligations`);
    expect(seen.body.people).toEqual({ [a.ownerId]: "owner" });
    expect((await a.owner.get(`${a.at}/obligations?format=csv`)).body).toContain("owner");
    expect((await a.owner.get(`${a.at}/obligations?format=csv`)).body).not.toContain(a.ownerId);

    // A name is typed by its owner: a spreadsheet must not run it.
    await admin("UPDATE katodoc_auth.\"user\" SET name = '=1+1' WHERE id = $1", [a.ownerId]);
    expect((await a.owner.get(`${a.at}/obligations?format=csv`)).body).toMatch(/'=1\+1/);
    await admin("UPDATE katodoc_auth.\"user\" SET name = 'owner' WHERE id = $1", [a.ownerId]);

    const byKey = await withKey(a.key, "POST", "/admin/obligations/review", body);
    const [[who, label]] = Object.entries(byKey.body.people) as [[string, string]];
    expect(who).toMatch(/^key:/);
    expect(label).not.toContain(who.slice(4));
    const log = (await a.owner.get(`${a.at}/admin/audit`)).body;
    expect(new Set(Object.keys(log.people))).toEqual(new Set(log.records.map((r: any) => r.userId).filter((u: string) => u in log.people)));
    expect(Object.keys(log.people)).not.toContain(b.ownerId);
    await a.owner.del(`${a.at}/admin/obligations/review?${new URLSearchParams({ source: source(a), id })}`);
  });

  it("reports how it treats documents, the same to everybody who can read", async () => {
    const [mine, viewers] = [await a.owner.get(`${a.at}/status`), await team.viewer.browser.get(`${a.at}/status`)];
    expect(mine.body).toMatchObject({ status: "ok", encrypted: true, role: "admin", scanner: "none", redaction: { secrets: true, personal: false }, dataLocation: { mode: expect.any(String), processors: expect.any(Array) } });
    expect(viewers.body).toEqual({ ...mine.body, role: "user" });
    expect(JSON.stringify(mine.body)).not.toMatch(/\/(Users|private|tmp|var)\/|https?:/);

    // What is wrong with an index is about the server's settings: that goes to its log, not to the organisation.
    logs.length = 0;
    await start({ embedder: new LocalHashEmbedder(64) });
    try {
      const broken = await a.owner.get(`${a.at}/status`);
      expect([broken.status, broken.body.status, broken.body.index]).toEqual([200, "degraded", { ok: false, missing: false }]);
      expect(logs.join("\n")).toContain('"msg":"index"');
    } finally {
      await start();
    }
    expect((await a.owner.get(`${a.at}/status`)).body.index.ok).toBe(true);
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

  it("deletes what is past its time, also in a workspace that nobody uses", async () => {
    await start({ env: { AUDIT_RETENTION_DAYS: "30" } });
    const ref = await createOrganization(db, { slug: `org-${++count}`, name: "R", ownerId: b.ownerId }, operator);
    expect((await ask(b.owner, `/o/org-${count}/w/main`)).body.status).toBe("insufficient_context"); // an empty workspace answers, without the model
    const auditFiles = async () => (await filesOf(ref)).filter((f) => /\/audit-/.test(f.path)).length;
    await start({ env: { AUDIT_RETENTION_DAYS: "30" } }); // nothing is open
    await housekeeping.run();
    expect(await auditFiles()).toBe(1);
    vi.useFakeTimers({ now: Date.now() + 40 * 86_400_000, toFake: ["Date"] });
    try {
      await housekeeping.run();
      expect(await auditFiles()).toBe(0);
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
