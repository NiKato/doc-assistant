/** What an organisation may use, its security log, how long things are kept, its export and its end. On a real database, through the server. */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { type Accounts, openAccounts } from "../server/auth/accounts";
import { Attempts } from "../server/auth/attempts";
import type { AccountsConfig } from "../server/auth/config";
import type { Mail } from "../server/auth/email";
import { createAccountsHandler } from "../server/auth/handler";
import { openHousekeeping } from "../server/housekeeping";
import { Limiter } from "../server/limiter";
import { openWorkspaces } from "../server/workspaces";
import { loadConfig } from "../src/config";
import { createMasterKeyFile, fileKeyProvider, type KeyProvider } from "../src/crypto/keyProvider";
import { type Database, openDatabase } from "../src/db/database";
import { migrate } from "../src/db/migrate";
import { LocalHashEmbedder } from "../src/embeddings/local";
import type { StructuredLlm, StructuredRequest, StructuredResponse } from "../src/llm/structuredLlm";
import { createKey } from "../src/tenancy/apiKeys";
import { type Exports, openExports } from "../src/tenancy/exports";
import { type Defaults, setLimit } from "../src/tenancy/limits";
import { createOrganization } from "../src/tenancy/organizations";
import type { Role } from "../src/tenancy/permissions";
import { recordForPerson } from "../src/tenancy/securityLog";
import { emptyUsage } from "../src/types";
import { appCode, Browser as AnyBrowser, PASSWORD, SITE } from "./browser";
import { postgresBin, startPostgres, type TestServer } from "./postgres";
import { unzip } from "./unzip";

const run = promisify(execFile);
const bin = postgresBin();
if (!bin) console.warn("PostgreSQL is not installed here: the lifecycle tests are skipped, not passed.");

const DAY = 86_400_000;
const text = (word: string) => Buffer.from(`# Leave\n\nEmployees of ${word} get 21 days of leave.`);

/** Finds the one sentence there is, or nothing. */
class SmallLlm implements StructuredLlm {
  readonly model = "small";
  calls = 0;
  ms = 1;
  async generate<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    this.calls += 1;
    await new Promise((r) => setTimeout(r, this.ms));
    const quote = /Employees of \w+ get \d+ days of leave\./.exec(req.messages.map((m) => m.content).join("\n"))?.[0];
    const data = req.purpose === "qa.answer"
      ? { interpretations: [], status: "insufficient_context", answer: "", citations: [], clarifying_question: null, missing_information: "leave" }
      : req.purpose === "extract.custom" ? { days: { value: quote ? 21 : null, evidence: quote ?? null } }
      : { title: "Leave", owner_team: null, effective_date: null, applies_to: [], obligations: quote ? [{ requirement: "Give leave", deadline: null, evidence: quote, who: null }] : [], contact_email: null };
    return { data: req.schema.parse(data) as z.infer<S>, rawText: "", usage: emptyUsage(), model: this.model, servedByFallback: false };
  }
}
const RECORD = { kind: "custom", fields: [{ name: "days", type: "number", required: true, description: "Days of leave" }], save: true };

describe.skipIf(!bin)("an organisation's life", () => {
  let dir: string;
  let root: string;
  let master: KeyProvider;
  let pgServer: TestServer;
  let db: Database;
  let accounts: Accounts;
  let server: Server;
  let port: number;
  let exports: Exports;
  let housekeeping: ReturnType<typeof openHousekeeping>;
  let attempts: Attempts;
  let mails: Mail[] = [];
  const llm = new SmallLlm();
  const logs: string[] = [];
  const log = (line: Record<string, unknown>) => void logs.push(JSON.stringify(line));
  const mailer = { send: async (m: Mail) => void mails.push(m) };
  const operator = { type: "operator", id: "test" } as const;
  const config: AccountsConfig = { databaseUrl: "", publicUrl: SITE, secure: true, secret: "test-only-Zk3v9Qp1Lx7Wm5Rt8Yb2", mail: { folder: "unused" } };
  const admin = <R = Record<string, any>>(sql: string, values?: unknown[]) => pgServer.admin<R>("kd", sql, values);
  class Browser extends AnyBrowser {
    constructor() {
      super(() => port);
    }
  }

  /** As after a restart: nothing in memory. */
  async function start(opts: { env?: Record<string, string>; atOnce?: number; limits?: Defaults } = {}) {
    await stop();
    const app = loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local", MASTER_KEY_FILE: join(dir, "master.key"), ...opts.env });
    const limiter = new Limiter(opts.atOnce ?? 4, 200);
    const orgLimits = opts.limits ?? {};
    const workspaces = openWorkspaces({ config: { app, root, open: 10, orgLimits }, db, master, embedder: new LocalHashEmbedder(), llm, limiter, log });
    exports = openExports({ db, root, master, workspaces, log, partBytes: 40_000 });
    housekeeping = openHousekeeping({ db, root, app, workspaces, exports, mailer, removeExpired: async () => {}, log });
    server = createServer(createAccountsHandler({
      db, accounts, mailer, attempts: { take: (...a: Parameters<Attempts["take"]>) => attempts.take(...a) } as Attempts, publicUrl: SITE, site: config, log, root, workspaces, exports, orgLimits, serverKeeps: { questions: 365, records: 0 },
      shared: { server: { maxBodyBytes: 200_000, maxBatchFiles: 5, llmConcurrency: 4, maxQueue: 200 }, limiter, log, checkLlm: async () => true },
    }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  }
  const stop = () => new Promise((r) => (server?.listening ? server.close(r) : r(undefined)));

  let count = 0;
  interface Person { id: string; email: string; browser: Browser; uri?: string }
  async function person(label: string, factor = false): Promise<Person> {
    const made = (await accounts.createPerson({ email: `${label}${++count}@example.com`, name: label, password: PASSWORD }))!;
    const browser = new Browser();
    await browser.signIn(made.email);
    if (!factor) return { ...made, browser };
    const { uri } = (await browser.post("/me/second-factor", { password: PASSWORD })).body;
    expect((await browser.post("/me/second-factor/confirm", { code: appCode(uri) })).status).toBe(200);
    return { ...made, browser, uri };
  }
  const join_ = (o: { orgId: string }, p: Person, role: Role) => db.withTenant(o, (tx) => tx.query("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [o.orgId, p.id, role]));
  async function organization(boss?: Person) {
    const owner = boss ?? (await person("owner", true));
    const [slug, name] = [`org-${++count}`, `Org ${count}`];
    const ref = await createOrganization(db, { slug, name, ownerId: owner.id }, operator);
    return { ...ref, slug, name, owner, o: `/o/${slug}`, at: `/o/${slug}/w/main`, manager: { orgId: ref.orgId, userId: owner.id, actor: { type: "user" as const, id: owner.id } } };
  }
  type Org = Awaited<ReturnType<typeof organization>>;
  const upload = (o: Org, name: string, content = text("Acme"), b: AnyBrowser = o.owner.browser) => b.send("POST", `${o.at}/admin/documents?filename=${encodeURIComponent(name)}`, content);
  const ask = (o: Org, n: number | string = 1, b: AnyBrowser = o.owner.browser) => b.post(`${o.at}/ask`, { question: `How many days of leave, number ${n}?` });
  const usage = async (o: Org) => Object.fromEntries((await o.owner.browser.get(`${o.o}/usage`)).body.usage.map((u: any) => [u.what, u.used]));
  const actions = async (o: { orgId: string }) => (await admin<{ a: string }>("SELECT action || ' ' || outcome AS a FROM katodoc.audit_logs WHERE org_id = $1 ORDER BY seq", [o.orgId])).map((r) => r.a);
  const filesIn = async (path: string) => (existsSync(path) ? (await readdir(path, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)) : []);
  /** What a program that goes round the server could do, with every protection of the database switched off. */
  const behind = (sql: string) => admin(`SET session_replication_role = replica; ${sql}`);
  async function later<T>(ms: number, work: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ now: Date.now() + ms, toFake: ["Date"] });
    try {
      return await work();
    } finally {
      vi.useRealTimers();
    }
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "lifecycle-"));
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
    accounts = openAccounts(config, mailer, log, (userId) => recordForPerson(db, userId, { action: "person.reset_password" }));
    attempts = new Attempts();
    await start();
  }, 90_000);
  beforeEach(() => {
    attempts = new Attempts();
    mails = [];
    llm.ms = 1;
  });
  afterAll(async () => {
    await stop();
    await accounts?.close();
    await db?.close();
    await pgServer?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  describe("limits", () => {
    it("lets exactly as many questions through as allowed, also at once, and another organisation goes on", async () => {
      const [a, b] = await Promise.all([organization(), organization()]);
      for (const o of [a, b]) expect((await upload(o, "leave.md")).status).toBe(200);
      await setLimit(db, a.orgId, "questions", 4, operator);
      const all = await Promise.all(Array.from({ length: 12 }, (_, i) => ask(a, i)));
      expect(all.map((r) => r.status).sort()).toEqual([...Array(4).fill(200), ...Array(8).fill(429)]);
      const refused = all.find((r) => r.status === 429)!.body;
      expect(refused).toMatchObject({ code: "LIMIT_REACHED", message: expect.stringMatching(/limit of 4 questions a month.*first of next month/) });
      // The same for a page that streams: a plain refusal, before anything is sent.
      const stream = await a.owner.browser.send("POST", `${a.at}/ask`, { question: "How many days?" }, { accept: "application/x-ndjson" });
      expect([stream.status, stream.body.code]).toEqual([429, "LIMIT_REACHED"]);
      expect((await usage(a))["questions"]).toBe(4);
      expect((await ask(b)).status).toBe(200);
      // A new month starts at nothing.
      await admin("UPDATE katodoc.usage_counters SET month = month - interval '1 month' WHERE org_id = $1", [a.orgId]);
      expect((await ask(a, "next month")).status).toBe(200);
    });

    it("counts documents and bytes with uploads that arrive together, and never refuses one that makes nothing larger", async () => {
      const a = await organization();
      await setLimit(db, a.orgId, "documents", 3, operator);
      const all = await Promise.all(Array.from({ length: 8 }, (_, i) => upload(a, `d${i}.md`)));
      expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, ...Array(5).fill(429)]);
      const [first] = all.flatMap((r, i) => (r.status === 200 ? [`d${i}.md`] : []));
      expect(await admin("SELECT status, incoming_bytes FROM katodoc.documents WHERE org_id = $1", [a.orgId])).toEqual(Array(3).fill({ status: "ready", incoming_bytes: null }));
      expect((await upload(a, first!, text("Changed"))).status).toBe(200); // a new version isn't a new document
      expect((await upload(a, "one-more.md")).body).toMatchObject({ code: "LIMIT_REACHED", message: expect.stringMatching(/3 documents\. Whoever/) });
      expect((await a.owner.browser.del(`${a.at}/admin/documents?source=${first}`)).status).toBe(200);
      expect((await upload(a, "one-more.md")).status).toBe(200);

      const b = await organization();
      await setLimit(db, b.orgId, "stored_bytes", 0.01, operator); // about 10 kB
      const big = (n: number) => Buffer.from(`# Text\n\n${"Some words here. ".repeat(n)}`);
      expect((await upload(b, "a.md", big(300))).status).toBe(200);
      const two = await Promise.all([upload(b, "b.md", big(250)), upload(b, "c.md", big(250))]);
      expect(two.map((r) => r.status).sort()).toEqual([200, 429]);
      expect((await upload(b, "a.md", big(500))).status).toBe(429);
      expect((await upload(b, "a.md", big(10))).status).toBe(200);
    });

    it("takes samples whole or not at all", async () => {
      const a = await organization();
      await setLimit(db, a.orgId, "documents", 2, operator);
      expect((await a.owner.browser.post(`${a.at}/admin/samples`)).body.code).toBe("LIMIT_REACHED");
      expect(await admin("SELECT 1 FROM katodoc.documents WHERE org_id = $1", [a.orgId])).toEqual([]);
      await setLimit(db, a.orgId, "documents", undefined, operator);
      expect((await a.owner.browser.post(`${a.at}/admin/samples`)).status).toBe(200);
    });

    it("reads a batch whole or not at all", async () => {
      const a = await organization();
      await Promise.all(["x.md", "y.md", "z.md"].map((n) => upload(a, n)));
      await setLimit(db, a.orgId, "extractions", 2, operator);
      const before = llm.calls;
      const batch = (...names: string[]) => a.owner.browser.post(`${a.at}/extract/batch`, { ...RECORD, files: names.map((source) => ({ source })) });
      expect((await batch("x.md", "y.md", "z.md")).body.code).toBe("LIMIT_REACHED");
      expect(llm.calls).toBe(before);
      expect((await batch("x.md", "y.md")).status).toBe(200);
      expect((await usage(a))["extractions"]).toBe(2);
      // The register stops there too, and says why.
      expect((await a.owner.browser.post(`${a.at}/admin/obligations`)).status).toBe(202);
      await vi.waitFor(async () => expect((await a.owner.browser.get(`${a.at}/obligations`)).body.run).toMatchObject({ status: "stopped", done: 0, failures: [{ message: expect.stringMatching(/limit of 2 files/) }] }));
    });

    it("come from the server's settings, unless the operator set another one, and owners and admins see them", async () => {
      await start({ limits: { questions: 1 } });
      const [a, b] = await Promise.all([organization(), organization()]);
      await Promise.all([a, b].map((o) => upload(o, "leave.md")));
      await setLimit(db, b.orgId, "questions", 2, operator);
      expect([(await ask(a, 1)).status, (await ask(a, 2)).status]).toEqual([200, 429]);
      expect([(await ask(b, 1)).status, (await ask(b, 2)).status, (await ask(b, 3)).status]).toEqual([200, 200, 429]);
      expect((await b.owner.browser.get(`${b.o}/usage`)).body).toEqual({
        usage: [
          { what: "documents", used: 1, most: null, per: "now" }, { what: "stored_bytes", used: 0, most: null, per: "now" }, { what: "questions", used: 2, most: 2, per: "month" },
          { what: "extractions", used: 0, most: null, per: "month" }, { what: "spend_micro_usd", used: 0, most: null, per: "month" },
        ],
        daysKept: { questions: null, records: null, securityLog: null },
      });
      expect(await actions(b)).toContain("organization.set_limit ok");
      await start();
    });

    it("answer one organisation while another one floods the server", async () => {
      await start({ atOnce: 1 });
      const [a, b] = await Promise.all([organization(), organization()]);
      await Promise.all([a, b].map((o) => upload(o, "leave.md")));
      llm.ms = 20;
      let done = 0;
      const flood = Promise.all(Array.from({ length: 25 }, (_, i) => ask(a, i).then((r) => (done++, r))));
      await vi.waitFor(() => expect(done).toBeGreaterThan(0));
      expect((await ask(b)).status).toBe(200);
      expect(done).toBeLessThan(12);
      expect((await flood).every((r) => r.status === 200)).toBe(true);
      await start();
    });

    it("stop one person, one key and one organisation that send too many requests, and nobody else", async () => {
      const [a, b] = await Promise.all([organization(), organization()]);
      const { key } = await createKey(db, a.manager, { label: "k", role: "viewer", workspace: "main", days: 1 });
      const keyed = () => new Browser().send("GET", "/documents", undefined, { authorization: `Bearer ${key}` });
      attempts = new Attempts(); // without the requests from before
      for (let i = 0; i < 599; i++) attempts.take("requests", a.owner.id);
      expect((await a.owner.browser.get("/me")).status).toBe(200);
      const stopped = await a.owner.browser.get("/me");
      expect(stopped).toMatchObject({ status: 429, body: { code: "TOO_MANY_REQUESTS", message: expect.stringMatching(/600 a minute/) } });
      expect(Number(stopped.headers["retry-after"])).toBeLessThanOrEqual(60);
      expect((await keyed()).status).toBe(200);
      for (let i = 0; i < 2999; i++) attempts.take("organizationRequests", a.orgId);
      expect((await keyed()).body.message).toMatch(/one organisation/);
      expect((await b.owner.browser.get(`${b.at}/documents`)).status).toBe(200);
    });
  });

  describe("the security log", () => {
    it("shows sign-ins and what people did with their account to owners and admins, and nobody else", async () => {
      const a = await organization();
      const [boss, member] = [await person("admin", true), await person("member")];
      await join_(a, boss, "admin");
      await join_(a, member, "member");
      const c = new Browser();
      await c.post("/auth/sign-in", { email: member.email, password: "not the password" });
      await vi.waitFor(async () => expect(await actions(a)).toContain("person.sign_in refused"));
      await c.signIn(member.email);
      await c.post("/me/password", { current: PASSWORD, new: "another long password" });
      const d = new Browser();
      await d.signIn(boss.email); // the code never comes
      expect((await actions(a)).filter((x) => x.startsWith("person."))).toEqual(["person.sign_in refused", "person.sign_in ok", "person.change_password ok", "person.password_right ok"]);
      await d.post("/auth/code", { code: appCode(boss.uri!) });
      expect((await actions(a)).at(-1)).toBe("person.sign_in ok");

      const { status, body } = await boss.browser.get(`${a.o}/log?limit=2`);
      expect(status).toBe(200);
      expect(body.entries.map((e: any) => [e.action, e.actor.name])).toEqual([["person.sign_in", "admin"], ["person.password_right", "admin"]]);
      expect(body.entries[0]).toMatchObject({ outcome: "ok", ip: "198.51.100.7", userAgent: "test browser", at: expect.any(String) });
      const older = (await boss.browser.get(`${a.o}/log?limit=500&before=${body.entries[1].number}`)).body.entries;
      expect(older[0].number).toBe(body.entries[1].number - 1);
      expect(older.at(-1)).toMatchObject({ number: 1, action: "organization.create" });
      for (const bad of ["limit=0", "limit=501", "before=x", "before=-1"]) expect((await boss.browser.get(`${a.o}/log?${bad}`)).status, bad).toBe(400);
      for (const path of ["log", "log/check", "usage"]) {
        expect((await c.get(`${a.o}/${path}`)).status).toBe(403);
        expect((await (await organization()).owner.browser.get(`${a.o}/${path}`)).status).toBe(404);
      }
    });

    it("doesn't write a sign-in into the log of an organisation the person isn't in", async () => {
      const [a, b] = await Promise.all([organization(), organization()]);
      const before = (await actions(b)).length;
      await new Browser().signIn(a.owner.email);
      expect((await actions(a)).at(-1)).toBe("person.password_right ok");
      expect((await actions(b)).length).toBe(before);
    });

    it("notices every change behind its back: inside, at the end, at the start, and a chain that was computed again", async () => {
      const check = async (o: Org) => (await o.owner.browser.get(`${o.o}/log/check`)).body;
      const fill = async () => {
        const o = await organization();
        for (let i = 0; i < 6; i++) await setLimit(db, o.orgId, "questions", i, operator);
        return o;
      };
      const [inside, end, begin, again, fine] = [await fill(), await fill(), await fill(), await fill(), await fill()];
      expect(await check(fine)).toMatchObject({ intact: true, problem: null, entries: 7, comparedUpTo: null });
      await housekeeping.run();
      const good = await check(fine);
      expect(good).toMatchObject({ intact: true, newest: { number: 7, hash: expect.stringMatching(/^[0-9a-f]{64}$/) }, comparedUpTo: expect.any(String) });
      expect(logs.some((l) => l.includes(good.newest.hash))).toBe(true); // also in the server's log

      const where = (o: Org, more: string) => `WHERE org_id = '${o.orgId}' AND ${more}`;
      await behind(`UPDATE katodoc.audit_logs SET actor_id = 'someone else' ${where(inside, "seq = 4")}`);
      expect(await check(inside)).toMatchObject({ intact: false, problem: expect.stringMatching(/^Entry 4 /) });
      await behind(`DELETE FROM katodoc.audit_logs ${where(end, "seq > 5")}`);
      expect(await check(end)).toMatchObject({ intact: false, problem: expect.stringMatching(/up to 7 were there.*now is 5/) });
      await behind(`DELETE FROM katodoc.audit_logs ${where(begin, "seq < 3")}`);
      expect(await check(begin)).toMatchObject({ intact: false, problem: "The entries from 1 to 2 are missing." });
      // Somebody who knows how the hashes are made changes one and all the later ones.
      await behind(`UPDATE katodoc.audit_logs SET actor_id = 'someone else' ${where(again, "seq = 4")}`);
      for (let n = 4; n <= 7; n++) {
        await behind(`UPDATE katodoc.audit_logs a SET previous_hash = (SELECT p.hash FROM katodoc.audit_logs p WHERE p.org_id = a.org_id AND p.seq = ${n - 1}) ${where(again, `seq = ${n}`)}`);
        await behind(`UPDATE katodoc.audit_logs a SET hash = katodoc.audit_hash(a) ${where(again, `seq = ${n}`)}`);
      }
      expect(await check(again)).toMatchObject({ intact: false, problem: expect.stringMatching(/^Entry 7 or one before it isn't the one/) });
      expect(await check(fine)).toMatchObject({ intact: true });
      // Outside the database: numbers and hashes, nothing else, and only for the server's own account.
      const [file] = await filesIn(join(root, ".log-hashes", fine.orgId));
      expect((await readFile(file!, "utf8")).trim()).toMatch(/^\{"at":"[^"]+","oldest":1,"newest":7,"hash":"[0-9a-f]{64}"\}$/);
    });
  });

  describe("how long things are kept", () => {
    it("is the owner's choice, but never longer than the server's, also where nobody works any more", async () => {
      const env = { AUDIT_RETENTION_DAYS: "50", RECORDS_RETENTION_DAYS: "50" };
      await start({ env });
      const [a, b] = await Promise.all([organization(), organization()]);
      for (const o of [a, b]) {
        await upload(o, "leave.md");
        await ask(o);
        expect((await o.owner.browser.post(`${o.at}/extract/batch`, { ...RECORD, files: [{ source: "leave.md" }] })).body.items[0].id).toBeTruthy();
      }
      const set = (o: Org, body: unknown) => o.owner.browser.post(`${o.o}/retention`, body);
      for (const bad of [{}, { questions: 1, records: 1 }, { questions: 0, records: 1, securityLog: 90 }, { questions: 1, records: 1, securityLog: 89 }, { questions: 1, records: 1, securityLog: 4000 }]) expect((await set(a, bad)).status, JSON.stringify(bad)).toBe(400);
      expect((await set(a, { questions: 10, records: 20, securityLog: 90 })).status).toBe(200);
      expect((await set(b, { questions: 3000, records: null, securityLog: null })).status).toBe(200);
      expect((await a.owner.browser.get(`${a.o}/usage`)).body.daysKept).toEqual({ questions: 10, records: 20, securityLog: 90 });
      expect((await actions(a)).at(-1)).toBe("organization.set_retention ok");

      await start({ env });
      const left = async (o: Org) => {
        const files = await filesIn(join(root, o.orgId));
        return [files.filter((f) => /\/audit-/.test(f)).length, files.filter((f) => /\/records-/.test(f)).length];
      };
      const [atFirst] = [await left(a)];
      expect(atFirst[0]).toBe(1);
      expect(atFirst[1]).toBeGreaterThan(0);
      const records = async (o: Org) => (await o.owner.browser.get(`${o.at}/records`)).body.records.length;
      await later(15 * DAY, () => housekeeping.run());
      expect([(await left(a))[0], (await left(b))[0]]).toEqual([0, 1]);
      expect(await records(a)).toBe(1);
      await later(25 * DAY, () => housekeeping.run());
      expect([await records(a), await records(b)]).toEqual([0, 1]);
      await later(60 * DAY, () => housekeeping.run());
      expect([(await left(b))[0], await records(b)]).toEqual([0, 0]);
      expect(logs.filter((l) => l.includes('"level":"error"') && /daily work|expired/.test(l))).toEqual([]);
      await start();
    });

    it("shortens the security log without breaking its check", async () => {
      const a = await organization();
      for (let i = 0; i < 4; i++) await setLimit(db, a.orgId, "questions", i, operator);
      await a.owner.browser.post(`${a.o}/retention`, { questions: null, records: null, securityLog: 90 });
      await housekeeping.run();
      // Written 100 days ago, hashes and all.
      for (let n = 1; n <= 3; n++) {
        await behind(`UPDATE katodoc.audit_logs SET at = at - interval '100 days' WHERE org_id = '${a.orgId}' AND seq = ${n}`);
      }
      await later(1.1 * DAY, () => housekeeping.run());
      expect((await a.owner.browser.get(`${a.o}/log/check`)).body).toMatchObject({ intact: true, entries: 3 });
      expect((await a.owner.browser.get(`${a.o}/log`)).body.entries.at(-1).number).toBe(4);
    });
  });

  /** Bytes, which the browser of the tests would turn into text. */
  const download = (b: AnyBrowser, path: string) =>
    new Promise<{ status: number; headers: Record<string, unknown>; bytes: Buffer }>((resolve, reject) => {
      const cookie = [...b.jar].map(([k, v]) => `${k}=${v}`).join("; ");
      httpRequest({ port, host: "127.0.0.1", path, headers: { "x-forwarded-proto": "https", "x-forwarded-for": b.ip, cookie } }, async (res) => {
        const chunks: Buffer[] = [];
        try {
          for await (const c of res) chunks.push(c as Buffer);
          resolve({ status: res.statusCode!, headers: res.headers, bytes: Buffer.concat(chunks) });
        } catch (err) {
          reject(err);
        }
      }).on("error", reject).end();
    });

  describe("the export", () => {
    const latest = async (o: Org) => (await o.owner.browser.get(`${o.o}/exports`)).body.export;
    const make = async (o: Org) => {
      const asked = await o.owner.browser.post(`${o.o}/exports`);
      expect(asked.status, JSON.stringify(asked.body)).toBe(200);
      await exports.settled();
      return asked.body.id as string;
    };

    it("has everything of the organisation and nothing of another, and only encrypted parts lie on the disk", async () => {
      const [a, other] = await Promise.all([organization(), organization()]);
      const member = await person("member");
      await join_(a, member, "member");
      await upload(a, "policies/čuvanje & rokovi.md", text("Acmefolk"));
      await upload(a, "old.md", text("Oldfolk"));
      await a.owner.browser.post(`${a.at}/admin/documents/archive`, { source: "old.md" });
      await upload(a, "secret.md", text("Secretfolk"));
      expect((await a.owner.browser.post(`${a.at}/admin/documents/access`, { source: "secret.md", access: "restricted", readers: [] })).status).toBe(200);
      await upload(other, "theirs.md", text("Otherfolk"));
      const noise = randomBytes(150_000).toString("base64").slice(0, 190_000);
      await upload(a, "long.txt", Buffer.from(noise));
      await ask(a, "=1+1", member.browser);
      expect((await member.browser.post(`${a.at}/extract/batch`, { ...RECORD, files: [{ source: "policies/čuvanje & rokovi.md" }] })).body.items[0].id).toBeTruthy();
      const { key, id: keyId } = await createKey(db, a.manager, { label: "=intranet", role: "viewer", workspace: "main", days: 1 });

      const id = await make(a);
      expect(await latest(a)).toMatchObject({ id, status: "ready", bytes: expect.any(Number), expiresAt: expect.any(String) });
      const got = await download(a.owner.browser, `${a.o}/exports/${id}/file`);
      expect(got.status).toBe(200);
      expect(got.headers).toMatchObject({ "content-type": "application/octet-stream", "content-length": String(got.bytes.length), "cache-control": "no-store", "content-disposition": expect.stringContaining(`${a.slug}-`) });
      const files = unzip(got.bytes);
      const read = (name: string) => files.get(name)!.toString("utf8");
      const w = "workspaces/main";
      expect(files.get(`${w}/documents/policies/čuvanje & rokovi.md`)!.equals(text("Acmefolk"))).toBe(true);
      expect(files.get(`${w}/documents/secret.md`)!.equals(text("Secretfolk"))).toBe(true);
      expect(read(`${w}/documents/long.txt`)).toBe(noise);
      expect([...files.keys()].filter((n) => n.startsWith(`${w}/archived-documents/`))).toHaveLength(1);
      expect([...files.keys()].filter((n) => !n.startsWith(w)).sort()).toEqual(
        ["README.txt", "organization.json", ...["access-keys", "invites", "members", "security-log", "workspace-members"].flatMap((n) => [`${n}.csv`, `${n}.json`])].sort());
      expect(JSON.parse(read("members.json")).map((m: any) => m.email).sort()).toEqual([a.owner.email, member.email].sort());
      expect(JSON.parse(read(`${w}/records.json`))).toMatchObject([{ owner: member.id }]);
      expect(JSON.parse(read(`${w}/documents.json`)).find((d: any) => d.source === "secret.md")).toMatchObject({ access: "restricted", readers: [] });
      const days = [...files.keys()].filter((n) => n.startsWith(`${w}/questions-log/`));
      expect(days).toHaveLength(1);
      expect(read(days[0]!)).toContain("number =1+1");
      expect(JSON.parse(read("security-log.json")).at(-1).action).toBe("export.start");
      expect(read("access-keys.csv")).toContain(`'=intranet`); // no formula in a spreadsheet
      const everything = [...files.values()].map((f) => f.toString("utf8")).join("\n");
      for (const no of ["Otherfolk", other.orgId, other.owner.email, key, PASSWORD]) expect(everything.includes(no), no).toBe(false);
      expect(everything).toContain(keyId);

      const parts = await filesIn(join(root, a.orgId, "exports"));
      expect(parts.length).toBeGreaterThan(3);
      for (const p of parts) {
        expect(p).toMatch(/\.kdoc$/);
        const bytes = await readFile(p);
        for (const word of ["Acmefolk", "README.txt", "members.json"]) expect(bytes.includes(word)).toBe(false);
      }
      expect((await actions(a)).slice(-2)).toEqual(["export.start ok", "export.download ok"]);
    });

    it("is for owners, signed in, at the moment of the download, and for a day", async () => {
      const [a, other] = await Promise.all([organization(), organization()]);
      const [boss, second] = [await person("admin", true), await person("second", true)];
      await join_(a, boss, "admin");
      await join_(a, second, "owner");
      const { key } = await createKey(db, a.manager, { label: "k", role: "admin", workspace: "main", days: 1 });
      const id = await make(a);
      const file = `${a.o}/exports/${id}/file`;
      expect((await boss.browser.post(`${a.o}/exports`)).status).toBe(403);
      expect((await boss.browser.get(`${a.o}/exports`)).status).toBe(403);
      expect((await boss.browser.get(file)).status).toBe(403);
      expect((await new Browser().get(file)).status).toBe(401);
      expect((await new Browser().send("GET", file, undefined, { authorization: `Bearer ${key}` })).status).toBe(403);
      expect((await other.owner.browser.get(file)).status).toBe(404);
      expect((await other.owner.browser.get(`${other.o}/exports/${id}/file`)).status).toBe(404);
      expect((await a.owner.browser.get(`${a.o}/exports/${"x".repeat(9)}/file`)).status).toBe(404);
      expect((await second.browser.get(file)).status).toBe(200);
      await a.owner.browser.post(`${a.o}/members/${second.id}`, { role: "admin" });
      expect((await second.browser.get(file)).status).toBe(403);

      await admin("UPDATE katodoc.exports SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
      expect((await a.owner.browser.get(file)).status).toBe(404);
      await housekeeping.run();
      expect((await latest(a)).status).toBe("expired");
      expect(await filesIn(join(root, a.orgId, "exports"))).toEqual([]);
    });

    it("is made once at a time, and at most five times a day", async () => {
      const a = await organization();
      const both = await Promise.all([1, 2, 3].map(() => a.owner.browser.post(`${a.o}/exports`)));
      expect(both.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      await exports.settled();
      for (let i = 0; i < 4; i++) await make(a); // the two refused ones don't count
      expect((await a.owner.browser.post(`${a.o}/exports`)).body.code).toBe("TOO_MANY_ATTEMPTS");
    });

    it("leaves nothing behind when it fails or the server stops, and can be asked for again", async () => {
      const a = await organization();
      await upload(a, "leave.md");
      const [document] = (await filesIn(join(root, a.orgId))).filter((f) => /\/documents-/.test(f));
      await chmod(document!, 0o000);
      const failed = await make(a);
      expect(await latest(a)).toMatchObject({ id: failed, status: "failed", bytes: null });
      expect((await a.owner.browser.get(`${a.o}/exports/${failed}/file`)).status).toBe(404);
      await chmod(document!, 0o600);
      await housekeeping.run();
      expect(await filesIn(join(root, a.orgId, "exports"))).toEqual([]);

      // Stopped halfway: the row says running, and one part is there.
      const id = await make(a);
      await admin("UPDATE katodoc.exports SET status = 'running', finished_at = NULL, expires_at = NULL, bytes = NULL, parts = NULL WHERE id = $1", [id]);
      expect((await a.owner.browser.post(`${a.o}/exports`)).status).toBe(409);
      await start();
      await housekeeping.run();
      expect((await latest(a)).status).toBe("failed");
      expect(await filesIn(join(root, a.orgId, "exports"))).toEqual([]);
      await make(a);
      expect((await latest(a)).status).toBe("ready");
    });

    it("isn't cleared away while it is being made", async () => {
      const a = await organization();
      for (let i = 0; i < 12; i++) expect((await upload(a, `n${i}.txt`, Buffer.from(randomBytes(75_000).toString("base64")))).status).toBe(200);
      const parts = () => filesIn(join(root, a.orgId, "exports"));
      const asked = await a.owner.browser.post(`${a.o}/exports`);
      expect(asked.status).toBe(200);
      let meanwhile = 0;
      while (exports.underWay(a.orgId)) {
        if ((await parts()).length) meanwhile++;
        await housekeeping.run();
        expect((await latest(a)).status).toMatch(/waiting|running|ready/);
      }
      expect(meanwhile).toBeGreaterThan(0); // it did run between two parts
      await exports.settled();
      await housekeeping.run();
      expect((await latest(a)).status).toBe("ready");
      expect(unzip((await download(a.owner.browser, `${a.o}/exports/${asked.body.id}/file`)).bytes).size).toBeGreaterThan(20);
    });

    it("breaks off instead of sending a file that looks complete, if a part can't be read", async () => {
      const a = await organization();
      const id = await make(a);
      for (const p of await filesIn(join(root, a.orgId, "exports"))) await rm(p);
      await expect(download(a.owner.browser, `${a.o}/exports/${id}/file`)).rejects.toThrow();
      expect((await a.owner.browser.get("/me")).status).toBe(200);
    });
  });

  describe("the end", () => {
    const remove = (o: Org, more: Record<string, unknown> = {}, b: AnyBrowser = o.owner.browser) => b.post(`${o.o}/delete`, { password: PASSWORD, name: o.name, ...more });
    const daysPass = (o: Org, days: number) => behind(`UPDATE katodoc.organizations SET deleting_since = deleting_since - interval '${days} days' WHERE id = '${o.orgId}'`);

    it("needs an owner, their password and the organisation's name", async () => {
      const [a, other] = await Promise.all([organization(), organization()]);
      const boss = await person("admin", true);
      await join_(a, boss, "admin");
      expect((await remove(a, {}, boss.browser)).status).toBe(403);
      expect((await remove(a, {}, other.owner.browser)).status).toBe(404);
      expect((await remove(a, { password: "not the password" })).body.code).toBe("WRONG_PASSWORD");
      expect((await remove(a, { name: "Another" })).status).toBe(400);
      expect((await remove(a, { name: undefined })).status).toBe(400);
      expect((await a.owner.browser.get(a.o)).status).toBe(200);
      const guesses = [];
      for (let i = 0; i < 10; i++) guesses.push((await remove(a, { password: `guess number ${i}` })).status);
      expect(guesses).toEqual([...Array(9).fill(403), 429]);
      expect((await remove(a)).status).toBe(429); // the right one doesn't help any more
      expect(mails).toEqual([]);
    });

    it("closes every way in at once, tells all owners, and can be stopped by any of them for seven days", async () => {
      const a = await organization();
      const [second, member] = [await person("second", true), await person("member")];
      await join_(a, second, "owner");
      await join_(a, member, "member");
      await upload(a, "leave.md");
      const { key } = await createKey(db, a.manager, { label: "k", role: "admin", workspace: "main", days: 1 });
      const keyed = () => new Browser().send("GET", "/documents", undefined, { authorization: `Bearer ${key}` });
      await a.owner.browser.post(`${a.o}/invites`, { email: `new${++count}@example.com`, role: "viewer" });
      const token = await vi.waitFor(() => /invite#(\S+)/.exec(mails.at(-1)!.text)![1]);
      mails = [];

      const done = await remove(a);
      expect(done.body).toMatchObject({ status: "ok", message: expect.stringMatching(/7 days.*backups.*provider/) });
      expect((Date.parse(done.body.deletesAt) - Date.now()) / DAY).toBeCloseTo(7, 1);
      for (const b of [a.owner.browser, second.browser, member.browser]) for (const path of [a.o, a.at, `${a.at}/documents`]) expect((await b.get(path)).status, path).toBe(404);
      expect((await keyed()).status).toBe(401);
      expect((await new Browser().post("/invites/look", { token })).status).toBe(404);
      await vi.waitFor(() => expect(mails.map((m) => m.to).sort()).toEqual([a.owner.email, second.email].sort()));
      expect(mails[0]!.subject).toContain(a.name);
      await housekeeping.run();
      expect((await filesIn(join(root, a.orgId))).length).toBeGreaterThan(0); // not yet

      expect((await second.browser.get("/me")).body.leaving).toEqual([{ address: a.slug, name: a.name, deletesAt: done.body.deletesAt }]);
      expect((await member.browser.get("/me")).body).not.toHaveProperty("leaving");
      const keep = (b: AnyBrowser) => b.post("/me/keep-organization", { address: a.slug });
      expect((await keep(member.browser)).status).toBe(403);
      expect((await keep((await organization()).owner.browser)).status).toBe(404);
      expect((await keep(second.browser)).status).toBe(200);
      expect((await keep(second.browser)).status).toBe(404);
      expect((await member.browser.get(`${a.at}/documents`)).body.files).toHaveLength(1);
      expect((await keyed()).status).toBe(200);
      expect((await actions(a)).slice(-2)).toEqual(["organization.start_deletion ok", "organization.stop_deletion ok"]);
      expect((await ask(a)).status).toBe(200);
    });

    it("leaves nothing after seven days but a receipt with numbers, and doesn't touch anybody else", async () => {
      const [a, b] = await Promise.all([organization(), organization()]);
      const [both, only] = [await person("both"), await person("only")];
      for (const p of [both, only]) await join_(a, p, "member");
      await join_(b, both, "member");
      for (const o of [a, b]) {
        await upload(o, "leave.md");
        await ask(o);
      }
      await a.owner.browser.post(`${a.o}/exports`);
      await exports.settled();
      await housekeeping.run();
      const theirs = async () => [await filesIn(join(root, b.orgId)), await filesIn(join(root, ".log-hashes", b.orgId)), (await actions(b)).length];
      const before = await theirs();
      await remove(a);
      await vi.waitFor(() => expect(mails).toHaveLength(1));
      await daysPass(a, 6.9);
      await housekeeping.run();
      expect(await filesIn(join(root, a.orgId))).not.toEqual([]);
      await daysPass(a, 0.2);
      expect((await a.owner.browser.post("/me/keep-organization", { address: a.slug })).body).toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/seven days are over/) });
      mails = [];
      await housekeeping.run();

      expect([existsSync(join(root, a.orgId)), existsSync(join(root, ".log-hashes", a.orgId))]).toEqual([false, false]);
      const tables = await admin<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname LIKE 'katodoc%' AND tablename <> 'deletion_receipts'");
      const rows = (await Promise.all(tables.map(({ t }) => admin(`SELECT to_jsonb(x)::text AS row FROM ${t} x`)))).flat().map((r) => r["row"]).join("\n");
      for (const no of [a.orgId, a.slug, a.owner.id, a.owner.email, only.id]) expect(rows.includes(no), no).toBe(false);
      expect(rows).toContain(both.email);
      const [receipt] = await admin("SELECT * FROM katodoc.deletion_receipts WHERE org_id = $1", [a.orgId]);
      expect(receipt).toMatchObject({ workspaces: "1", documents: "1", bytes: String(text("Acme").length), members: "3", accounts: "2" });
      expect(JSON.stringify(receipt)).not.toMatch(/Org \d|leave|example/);
      expect(mails).toEqual([{ to: a.owner.email, subject: "Your organisation on KatoDoc was deleted", text: expect.stringContaining(a.orgId) }]);
      expect((await only.browser.get("/me")).status).toBe(401);
      expect((await both.browser.get("/me")).body.organizations).toHaveLength(1);
      expect(await theirs()).toEqual(before);
      expect((await ask(b, 2)).status).toBe(200);
      await housekeeping.run();
      expect(mails).toHaveLength(1);
    });

    it("goes on after it was interrupted, and waits for a request that is still running", async () => {
      const a = await organization();
      await upload(a, "leave.md");
      llm.ms = 400;
      const slow = ask(a);
      await vi.waitFor(async () => expect((await usage(a))["questions"]).toBe(1));
      await remove(a);
      await daysPass(a, 8);
      await housekeeping.run();
      expect(existsSync(join(root, a.orgId))).toBe(true);
      expect((await slow).status).toBe(200);

      // The files are gone, then the database fails.
      await admin("ALTER FUNCTION katodoc.purge_organization() RENAME TO purge_later");
      await housekeeping.run();
      expect(existsSync(join(root, a.orgId))).toBe(false);
      expect(await admin("SELECT status FROM katodoc.organizations WHERE id = $1", [a.orgId])).toEqual([{ status: "deleting" }]);
      expect(logs.some((l) => l.includes("deletion failed") && l.includes(a.orgId))).toBe(true);
      await admin("ALTER FUNCTION katodoc.purge_later() RENAME TO purge_organization");
      await housekeeping.run();
      expect(await admin("SELECT 1 FROM katodoc.organizations WHERE id = $1", [a.orgId])).toEqual([]);
      expect(await admin("SELECT documents FROM katodoc.deletion_receipts WHERE org_id = $1", [a.orgId])).toEqual([{ documents: "1" }]);
    });
  });

  it("gives the operator commands for limits, a deletion, a receipt and a lost second factor, and writes each down", async () => {
    const [a, b, gone] = await Promise.all([organization(), organization(), organization()]);
    const mailFolder = join(dir, "mail");
    const env = {
      PATH: process.env["PATH"], HOME: dir, DATABASE_URL: config.databaseUrl, PUBLIC_URL: "http://localhost:9", AUTH_SECRET: randomBytes(32).toString("base64"), MAIL_FOLDER: mailFolder,
      LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local",
    };
    const cli = (...args: string[]) => run(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../cli/organization.ts"), ...args], { env, cwd: join(import.meta.dirname, "..") }).then((r) => ({ ok: true, out: r.stdout }), (e) => ({ ok: false, out: String(e.stderr) }));
    for (const o of [b, gone]) await o.owner.browser.post(`${o.o}/delete`, { password: PASSWORD, name: o.name });
    await behind(`UPDATE katodoc.organizations SET deleting_since = deleting_since - interval '8 days' WHERE id = '${gone.orgId}'`);
    await housekeeping.run();

    const [limit, keep, receipt, factor, wrong, unknown] = await Promise.all([
      cli("--address", a.slug, "--limit", "questions=7", "--limit", "documents=default"), cli("--address", b.slug, "--keep"), cli("--receipt", gone.orgId), cli("--remove-second-factor", a.owner.email),
      cli("--address", a.slug, "--limit", "questions=lots"), cli("--address", "none-such", "--usage"),
    ]);
    expect(limit.out).toMatch(/questions\s+0 of 7 this month/);
    expect(keep).toMatchObject({ ok: true });
    expect((await b.owner.browser.get(b.o)).status).toBe(200);
    expect(JSON.parse(receipt.out)).toMatchObject({ orgId: gone.orgId, members: 1 });
    expect(factor).toMatchObject({ ok: true });
    expect([wrong.ok, unknown.ok]).toEqual([false, false]);
    expect(unknown.out).toContain("No organisation has the address none-such.");

    expect(await actions(a)).toEqual(expect.arrayContaining(["organization.set_limit ok", "organization.look_at_usage ok", "person.lose_second_factor ok"]));
    expect((await actions(b)).at(-1)).toBe("organization.stop_deletion ok");
    expect(await admin("SELECT DISTINCT actor_type FROM katodoc.audit_logs WHERE org_id = $1 AND action = 'person.lose_second_factor'", [a.orgId])).toEqual([{ actor_type: "operator" }]);
    // Signed out; the password alone lets them in, but not into the organisation before a new second factor.
    expect((await a.owner.browser.get("/me")).status).toBe(401);
    expect((await a.owner.browser.signIn(a.owner.email)).body).toEqual({ status: "ok" });
    expect((await a.owner.browser.get(a.o)).body.code).toBe("SECOND_FACTOR_NEEDED");
    expect((await Promise.all((await filesIn(mailFolder)).map((f) => readFile(f, "utf8")))).join("\n")).toContain("second factor of your KatoDoc account was removed");
  }, 30_000);
});
