import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/db/database";
import { migrate } from "../src/db/migrate";
import { AppError } from "../src/errors";
import { createKey } from "../src/tenancy/apiKeys";
import type { Exports } from "../src/tenancy/exports";
import { listMembers } from "../src/tenancy/members";
import { createOrganization, openOrganization } from "../src/tenancy/organizations";
import { ORG_PERMISSIONS, type Role, ROLES, canInOrg } from "../src/tenancy/permissions";
import { recordForPerson } from "../src/tenancy/securityLog";
import { addressFor, changeWorkspace, createWorkspace, listWorkspaces, MOST_WORKSPACES } from "../src/tenancy/workspaces";
import { type Accounts, openAccounts } from "../server/auth/accounts";
import { Attempts } from "../server/auth/attempts";
import type { AccountsConfig } from "../server/auth/config";
import type { Mail } from "../server/auth/email";
import { createAccountsHandler } from "../server/auth/handler";
import { authRoutes } from "../server/auth/routes";
import { Limiter } from "../server/limiter";
import type { Workspace } from "../server/workspace";
import { WorkspaceRegistry } from "../src/tenancy/registry";
import { appCode, Browser as AnyBrowser, PASSWORD, SITE } from "./browser";
import { postgresBin, startPostgres, type TestServer } from "./postgres";

const bin = postgresBin();
if (!bin) console.warn("PostgreSQL is not installed here: the sign-in tests are skipped, not passed.");

const operator = { type: "operator", id: "test" } as const;

/** A code that is certainly wrong now and in the periods beside it. */
function wrongCode(uri: string): string {
  const near = [-60_000, -30_000, 0, 30_000, 60_000].map((d) => appCode(uri, Date.now() + d));
  return ["000000", "111111", "222222", "333333", "444444", "555555"].find((c) => !near.includes(c))!;
}

describe.skipIf(!bin)("accounts", () => {
  let pgServer: TestServer;
  let db: Database;
  let accounts: Accounts;
  let server: Server;
  let port: number;
  let attempts: Attempts;
  let mails: Mail[] = [];
  let mailWorks = true;
  const logs: string[] = [];
  /** Everything that must never be written down anywhere. */
  const secrets = new Set<string>([PASSWORD]);
  const outside = vi.spyOn(globalThis, "fetch");
  const admin = <R = Record<string, any>>(sql: string, values?: unknown[]) => pgServer.admin<R>("kd", sql, values);
  const config: AccountsConfig = { databaseUrl: "", publicUrl: SITE, secure: true, secret: "test-only-Zk3v9Qp1Lx7Wm5Rt8Yb2", mail: { folder: "unused" } };

  class Browser extends AnyBrowser {
    constructor(ip?: string) {
      super(() => port, ip);
    }
  }

  let count = 0;
  /** An account with a password, not in any organisation. */
  async function person(label = "p") {
    const email = `${label}${++count}@example.com`;
    const made = await accounts.createPerson({ email, name: label, password: PASSWORD });
    return { ...made!, email };
  }
  async function secondFactor(b: Browser): Promise<{ uri: string; backupCodes: string[] }> {
    const { status, body } = await b.post("/me/second-factor", { password: PASSWORD });
    expect(status).toBe(200);
    secrets.add(new URL(body.uri).searchParams.get("secret")!);
    for (const c of body.backupCodes) secrets.add(c);
    expect((await b.post("/me/second-factor/confirm", { code: appCode(body.uri) })).status).toBe(200);
    return body;
  }
  /** An organisation with one signed-in person of each role. Owner and admin have their second factor. */
  async function team() {
    const slug = `org-${++count}`;
    const people = {} as Record<Role, { id: string; email: string; browser: Browser; factor?: { uri: string; backupCodes: string[] } }>;
    await Promise.all(ROLES.map(async (role) => {
      const p = await person(role);
      const browser = new Browser();
      await browser.signIn(p.email);
      people[role] = { ...p, browser, ...(["owner", "admin"].includes(role) && { factor: await secondFactor(browser) }) };
    }));
    const ref = await createOrganization(db, { slug, name: `Org ${count}`, ownerId: people.owner.id }, operator);
    await db.withTenant(ref, async (tx) => {
      for (const role of ["admin", "member", "viewer"] as const) await tx.query("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [ref.orgId, people[role].id, role]);
    });
    return { ...ref, slug, ...people };
  }
  const lastToken = (kind: "invite" | "reset", to: string) => {
    const mail = mails.findLast((m) => m.to === to && m.text.includes(`/${kind}#`));
    const token = mail && new RegExp(`${SITE}/${kind}#(\\S+)`).exec(mail.text)?.[1];
    if (token) secrets.add(token);
    return token;
  };
  const mailTo = (kind: "invite" | "reset", to: string) => vi.waitFor(() => { const t = lastToken(kind, to); expect(t).toBeDefined(); return t!; });
  const actions = async (orgId: string) => (await admin<{ action: string }>("SELECT action FROM katodoc.audit_logs WHERE org_id = $1 ORDER BY seq", [orgId])).map((r) => r.action);

  beforeAll(async () => {
    pgServer = await startPostgres(bin!);
    await pgServer.admin("postgres", "CREATE ROLE host_admin LOGIN CREATEROLE");
    await pgServer.admin("postgres", "CREATE DATABASE kd OWNER host_admin");
    await migrate(pgServer.url("host_admin", "kd"), join(import.meta.dirname, "../db/migrations"), { apply: true });
    await admin("CREATE ROLE server LOGIN IN ROLE katodoc_app");
    config.databaseUrl = pgServer.url("server", "kd");
    const log = (line: Record<string, unknown>) => void logs.push(JSON.stringify(line));
    const mailer = { send: async (m: Mail) => { if (!mailWorks) throw new Error("no connection"); mails.push(m); } };
    db = openDatabase(config.databaseUrl, { log });
    const none = new WorkspaceRegistry<Workspace>(() => { throw new Error("not in these tests: see isolation.test.ts"); }, { max: 1 });
    const noExports = Object.fromEntries(["start", "latest", "open"].map((name) => [name, async () => { throw new AppError("NOT_FOUND", "not in these tests: see lifecycle.test.ts"); }])) as unknown as Exports;
    accounts = openAccounts(config, mailer, log, (userId) => recordForPerson(db, userId, { action: "person.reset_password" }));
    await db.ready();
    await accounts.ready();
    const deps = { db, accounts, mailer, publicUrl: SITE, site: config, log, root: join(tmpdir(), "katodoc-not-there"), workspaces: none, exports: noExports, orgLimits: {}, serverKeeps: { questions: 365, records: 0 }, shared: { server: { maxBodyBytes: 1000, maxBatchFiles: 1, llmConcurrency: 1, maxQueue: 1 }, limiter: new Limiter(1, 1), log, checkLlm: async () => true }, attempts: { take: (...a: Parameters<Attempts["take"]>) => attempts.take(...a) } as Attempts };
    server = createServer(createAccountsHandler(deps));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  }, 60_000);
  beforeEach(() => {
    attempts = new Attempts();
    mails = [];
    mailWorks = true;
  });
  afterAll(async () => {
    await new Promise((r) => (server ? server.close(r) : r(undefined)));
    await accounts?.close();
    await db?.close();
    await pgServer?.stop();
  });

  describe("signing in", () => {
    it("gives a cookie that only this host's own https page can use, and that scripts can't read", async () => {
      const p = await person();
      const b = new Browser();
      const a = await b.signIn(p.email.toUpperCase());
      expect(a.body).toEqual({ status: "ok" }); // not the token
      expect(a.cookies).toHaveLength(1);
      const [name, ...attributes] = a.cookies[0]!.split("; ");
      expect(name).toMatch(/^__Host-katodoc\.session_token=/);
      expect(attributes.map((x) => x.toLowerCase()).sort()).toEqual(["httponly", "max-age=259200", "path=/", "samesite=lax", "secure"]);
      expect((await b.get("/me")).body).toEqual({ name: "p", email: p.email, secondFactor: false, organizations: [] });
      const before = new Map(b.jar);
      await b.post("/auth/sign-out");
      b.jar = before; // whoever copied the cookie has nothing either
      expect((await b.get("/me")).status).toBe(401);
    });

    it("doesn't accept a changed cookie", async () => {
      const p = await person();
      const b = new Browser();
      await b.signIn(p.email);
      const [[name, value]] = [...b.jar] as [[string, string]];
      const token = decodeURIComponent(value).split(".")[0]!;
      for (const bad of [token, `${token}.`, `${token}.${"A".repeat(43)}%3D`, value.slice(0, -6) + "AAA%3D", ""]) {
        b.jar.set(name, bad);
        expect((await b.get("/me")).status, bad).toBe(401);
      }
    });

    it("never says whether an address has an account", async () => {
      const p = await person();
      const b = new Browser();
      const wrong = await b.post("/auth/sign-in", { email: p.email, password: "not the password" });
      const unknown = await b.post("/auth/sign-in", { email: "nobody@example.com", password: "not the password" });
      expect(wrong.status).toBe(401);
      expect([unknown.status, unknown.body, unknown.cookies]).toEqual([wrong.status, wrong.body, wrong.cookies]);
      const [a, c] = [await b.post("/auth/forgot", { email: p.email }), await b.post("/auth/forgot", { email: "nobody@example.com" })];
      expect([c.status, c.body]).toEqual([a.status, a.body]);
      await mailTo("reset", p.email);
      expect(mails.map((m) => m.to)).toEqual([p.email]);
    });

    it("has no other way in: Better Auth's own routes don't exist", async () => {
      const b = new Browser();
      for (const path of ["/auth/sign-up/email", "/auth/sign-in/email", "/auth/get-session", "/auth/update-user", "/auth/change-email", "/auth/delete-user", "/auth/two-factor/disable", "/auth/sign-in/social", "/auth/ok"]) {
        for (const method of ["GET", "POST"]) expect((await b.send(method, path, method === "POST" ? { email: "x@example.com", password: PASSWORD, name: "x" } : undefined)).status, path).toBe(404);
      }
    });
  });

  describe("limits", () => {
    it("stops guessing one account's password, from any address, also when all guesses come at once", async () => {
      const p = await person();
      const guesses = await Promise.all(Array.from({ length: 14 }, (_, i) => new Browser(`203.0.113.${i}`).post("/auth/sign-in", { email: p.email, password: `guess number ${i}` })));
      expect(guesses.map((g) => g.status).sort()).toEqual([...Array(10).fill(401), ...Array(4).fill(429)]);
      const right = await new Browser("203.0.113.99").post("/auth/sign-in", { email: p.email, password: PASSWORD });
      expect(right).toMatchObject({ status: 429, body: { code: "TOO_MANY_ATTEMPTS" } });
      expect(Number(right.headers["retry-after"])).toBeGreaterThan(0);
    });
    it("doesn't count sign-ins that were right against the account", async () => {
      const p = await person();
      for (let i = 0; i < 12; i++) await new Browser().signIn(p.email);
    });
    it("stops one address trying many accounts, whatever it writes into the header", async () => {
      const b = new Browser();
      const last = async (i: number) => (await b.send("POST", "/auth/sign-in", { email: `a${i}@example.com`, password: "x" }, { "x-forwarded-for": `10.0.0.${i}, 198.51.100.7` })).status;
      const all = await Promise.all(Array.from({ length: 61 }, (_, i) => last(i)));
      expect(all.filter((s) => s === 429)).toHaveLength(1);
      expect((await new Browser("198.51.100.8").post("/auth/sign-in", { email: "a@example.com", password: "x" })).status).toBe(401);
    });
    it("sends one address three reset emails an hour, and says the same without an account", async () => {
      const p = await person();
      for (const email of [p.email, "nobody@example.com"]) {
        const all = [];
        for (let i = 0; i < 4; i++) all.push((await new Browser().post("/auth/forgot", { email })).status);
        expect(all).toEqual([200, 200, 200, 429]);
      }
    });
  });

  describe("the second factor", () => {
    it("is asked for after the password, and a session only follows the code", async () => {
      const p = await person();
      const first = new Browser();
      await first.signIn(p.email);
      const other = new Browser();
      await other.signIn(p.email); // opened with the password alone
      const factor = await secondFactor(first);
      expect((await first.get("/me")).body.secondFactor).toBe(true);
      expect((await other.get("/me")).status).toBe(401);

      const b = new Browser();
      expect((await b.signIn(p.email)).body).toEqual({ status: "code_needed" });
      for (const c of (await b.signIn(p.email)).cookies) expect(c).toMatch(/^__Host-katodoc\.[\w-]+=.*; HttpOnly; Secure; SameSite=Lax$/i);
      expect((await b.get("/me")).status).toBe(401);
      expect((await b.post("/auth/code", { code: wrongCode(factor.uri) })).body.code).toBe("WRONG_CODE");
      expect((await b.get("/me")).status).toBe(401);
      expect((await b.post("/auth/code", { code: appCode(factor.uri) })).status).toBe(200);
      expect((await b.get("/me")).body.email).toBe(p.email);
      // The code alone, without the password, is nothing.
      expect((await new Browser().post("/auth/code", { code: appCode(factor.uri) })).body.code).toBe("SIGN_IN_AGAIN");
    });

    it("isn't in force before the first code, and stops guessing", async () => {
      const p = await person();
      const b = new Browser();
      await b.signIn(p.email);
      expect((await b.post("/me/second-factor", { password: "not the password" })).body.code).toBe("WRONG_PASSWORD");
      const { body } = await b.post("/me/second-factor", { password: PASSWORD });
      expect((await b.post("/me/second-factor/confirm", { code: wrongCode(body.uri) })).status).toBe(403);
      expect((await b.get("/me")).body.secondFactor).toBe(false);
      expect((await new Browser().signIn(p.email)).body.status).toBe("ok");
      expect((await b.post("/me/second-factor/confirm", { code: appCode(body.uri) })).status).toBe(200);

      const c = new Browser();
      await c.signIn(p.email);
      const all = [];
      for (let i = 0; i < 6; i++) all.push((await c.post("/auth/code", { code: wrongCode(body.uri) })).body.code);
      expect(all).toEqual([...Array(5).fill("WRONG_CODE"), "SIGN_IN_AGAIN"]);
      expect((await c.post("/auth/code", { code: appCode(body.uri) })).body.code).toBe("SIGN_IN_AGAIN");
    });

    it("takes each backup code once, and needs a code and the password to be removed", async () => {
      const p = await person();
      const b = new Browser();
      await b.signIn(p.email);
      const { uri, backupCodes } = await secondFactor(b);
      const sign = async (code: string) => { const c = new Browser(); await c.signIn(p.email); return (await c.post("/auth/code", { code })).status; };
      expect(await sign(backupCodes[0]!)).toBe(200);
      expect(await sign(backupCodes[0]!)).toBe(403);
      const fresh = (await b.post("/me/backup-codes", { password: PASSWORD })).body.backupCodes as string[];
      for (const c of fresh) secrets.add(c);
      expect(await sign(backupCodes[1]!)).toBe(403);
      expect(await sign(fresh[1]!)).toBe(200);
      expect((await b.post("/me/second-factor/remove", { password: PASSWORD, code: wrongCode(uri) })).status).toBe(403);
      expect((await b.post("/me/second-factor/remove", { password: "not the password", code: appCode(uri) })).status).toBe(403);
      expect((await b.get("/me")).body.secondFactor).toBe(true);
      expect((await b.post("/me/second-factor/remove", { password: PASSWORD, code: appCode(uri) })).status).toBe(200);
      expect((await b.get("/me")).body.secondFactor).toBe(false);
    });

    it("is needed before an owner or admin can do anything in the organisation", async () => {
      for (const role of ROLES) {
        const p = await person();
        const boss = await person();
        const ref = await createOrganization(db, { slug: `sf-${++count}`, name: "SF", ownerId: boss.id }, operator);
        await db.withTenant(ref, (tx) => tx.query("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [ref.orgId, p.id, role]));
        const b = new Browser();
        await b.signIn(p.email);
        const strict = role === "owner" || role === "admin";
        for (const path of [`/o/sf-${count}`, `/o/sf-${count}/w/main`]) {
          const a = await b.get(path);
          expect([a.status, a.body.code], `${role} ${path}`).toEqual(strict ? [403, "SECOND_FACTOR_NEEDED"] : [200, undefined]);
        }
        expect((await b.get("/me")).body.organizations[0].secondFactorNeeded).toBe(strict);
      }
    });
  });

  describe("passwords", () => {
    it("ends every other session when it is changed", async () => {
      const p = await person();
      const [b, other] = [new Browser(), new Browser()];
      await b.signIn(p.email);
      await other.signIn(p.email);
      expect((await b.post("/me/password", { current: "not the password", new: "another long password" })).body.code).toBe("WRONG_PASSWORD");
      expect((await b.post("/me/password", { current: PASSWORD, new: "too short" })).status).toBe(400);
      expect((await other.get("/me")).status).toBe(200);
      secrets.add("another long password");
      expect((await b.post("/me/password", { current: PASSWORD, new: "another long password" })).status).toBe(200);
      expect((await b.get("/me")).status).toBe(200);
      expect((await other.get("/me")).status).toBe(401);
      expect((await new Browser().post("/auth/sign-in", { email: p.email, password: PASSWORD })).status).toBe(401);
      await vi.waitFor(() => expect(mails.at(-1)).toMatchObject({ to: p.email, subject: "Your KatoDoc password was changed" }));
    });

    it("is reset by a link that works once, and ends sessions and half-finished sign-ins", async () => {
      const p = await person();
      const b = new Browser();
      await b.signIn(p.email);
      const factor = await secondFactor(b);
      const half = new Browser();
      await half.signIn(p.email); // the old password is right, the code still missing
      await new Browser().post("/auth/forgot", { email: p.email });
      const first = await mailTo("reset", p.email);
      mails = [];
      await new Browser().post("/auth/forgot", { email: p.email });
      const token = await mailTo("reset", p.email);
      expect((await new Browser().post("/auth/reset", { token: "x".repeat(24), password: PASSWORD })).body.code).toBe("LINK_EXPIRED");
      secrets.add("a brand new password");
      expect((await new Browser().post("/auth/reset", { token, password: "a brand new password" })).status).toBe(200);
      for (const used of [token, first]) expect((await new Browser().post("/auth/reset", { token: used, password: "yet another password" })).body.code).toBe("LINK_EXPIRED");
      expect((await b.get("/me")).status).toBe(401);
      expect((await half.post("/auth/code", { code: appCode(factor.uri) })).status).toBe(401);
      // The mailbox alone isn't enough either.
      expect((await new Browser().signIn(p.email, "a brand new password")).body.status).toBe("code_needed");
    });

    it("can't be reset with a link that is too old", async () => {
      const p = await person();
      await new Browser().post("/auth/forgot", { email: p.email });
      const token = await mailTo("reset", p.email);
      await admin(`UPDATE katodoc_auth."verification" SET "expiresAt" = now() - interval '1 second' WHERE "value" = $1`, [p.id]);
      expect((await new Browser().post("/auth/reset", { token, password: "a brand new password" })).status).toBe(400);
    });

    it("signs out everywhere", async () => {
      const p = await person();
      const [b, other] = [new Browser(), new Browser()];
      await b.signIn(p.email);
      await other.signIn(p.email);
      expect((await b.post("/me/sign-out-everywhere")).status).toBe(200);
      for (const x of [b, other]) expect((await x.get("/me")).status).toBe(401);
    });

    it("ends a session nobody has used, and clears it away", async () => {
      const p = await person();
      const b = new Browser();
      await b.signIn(p.email);
      await admin(`UPDATE katodoc_auth."session" SET "expiresAt" = now() - interval '1 second' WHERE "userId" = $1`, [p.id]);
      await accounts.removeExpired();
      expect(await admin(`SELECT 1 FROM katodoc_auth."session" WHERE "userId" = $1`, [p.id])).toEqual([]);
      expect((await b.get("/me")).status).toBe(401);
    });
  });

  describe("requests from elsewhere", () => {
    it("refuses every change that doesn't come from our own page, before anything else", async () => {
      const t = await team();
      const before = await admin("SELECT count(*) FROM katodoc.audit_logs");
      for (const route of authRoutes.filter((r) => r.method !== "GET")) {
        const path = route.path.replace(":org", t.slug).replace(":user", t.viewer.id).replace(":id", randomUUID());
        for (const origin of ["https://evil.example", "null", undefined, `${SITE}.evil.example`, "http://katodoc.test", `${SITE}:8443`]) {
          const a = await t.owner.browser.send(route.method, path, route.method === "POST" ? {} : undefined, { origin });
          expect([a.status, a.body.code], `${route.method} ${path} from ${origin}`).toEqual([403, "WRONG_ORIGIN"]);
        }
      }
      expect(await admin("SELECT count(*) FROM katodoc.audit_logs")).toEqual(before);
      expect((await t.owner.browser.get("/me")).status).toBe(200);
    });
    it("takes only JSON with the fields it knows", async () => {
      const b = new Browser();
      const right = { email: "x@example.com", password: "x" };
      expect((await b.send("POST", "/auth/sign-in", "email=x%40example.com&password=x", { "content-type": "application/x-www-form-urlencoded" })).status).toBe(415);
      expect((await b.send("POST", "/auth/sign-in", JSON.stringify(right), { "content-type": "text/plain" })).status).toBe(415);
      for (const bad of [{ ...right, orgId: randomUUID() }, { ...right, trustDevice: true }, { email: ["x"], password: "x" }, { email: "x" }, [], "{"]) expect((await b.post("/auth/sign-in", bad)).status, JSON.stringify(bad)).toBe(400);
      expect((await b.post("/auth/sign-in", { ...right, password: "x".repeat(20_000) })).status).toBe(413);
    });
    it("sends the protective headers with every answer, and only answers over https", async () => {
      const b = new Browser();
      for (const a of [await b.get("/me"), await b.get("/nothing"), await b.post("/auth/sign-out")]) {
        expect(a.headers).toMatchObject({
          "strict-transport-security": "max-age=31536000", "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cache-control": "no-store", "cross-origin-resource-policy": "same-origin",
        });
        expect(a.headers["access-control-allow-origin"]).toBeUndefined();
      }
      for (const proto of [undefined, "http", "https, http"]) expect((await b.send("GET", "/me", undefined, { "x-forwarded-proto": proto })).body.code).toBe("HTTPS_REQUIRED");
      expect((await b.send("GET", "/health", undefined, { "x-forwarded-proto": undefined })).body).toEqual({ status: "ok" });
    });

    it("gives out the pages without a sign-in, locked down, and nothing else from their folder", async () => {
      const b = new Browser();
      for (const path of ["/", "/invite", "/reset", "/ui/settings.js", "/ui/account.css"]) {
        const page = await b.get(path);
        expect([path, page.status]).toEqual([path, 200]);
        expect(page.headers).toMatchObject({ "strict-transport-security": "max-age=31536000", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY" });
        const policy = String(page.headers["content-security-policy"]);
        for (const rule of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'"]) expect(policy.split("; ")).toContain(rule);
        expect(policy).not.toMatch(/unsafe|\*/);
        const post = await b.post(path);
        expect([post.status, post.headers["allow"]]).toEqual([405, "GET"]);
      }
      for (const path of ["/ui/other.js", "/ui/", "/ui/../pages.ts", "/ui/%2e%2e/pages.ts", "/index.html"]) expect([401, 404], path).toContain((await b.get(path)).status);
      expect((await b.send("GET", "/", undefined, { "x-forwarded-proto": "http" })).body).toMatchObject({ code: "HTTPS_REQUIRED" });
    });

    it("lists the workspaces somebody may open, and doesn't name the others", async () => {
      const [t, other] = await Promise.all([team(), team()]);
      const [board] = await db.withTenant(t, (tx) => tx.query<{ id: string }>("INSERT INTO katodoc.workspaces (org_id, slug, name, access) VALUES ($1, 'board', 'Board', 'restricted') RETURNING id", [t.orgId]));
      const seen = async (b: Browser) => (await b.get("/me")).body.organizations.map((o: any) => [o.address, o.workspaces.map((w: any) => w.address).sort()]);
      const all = [[t.slug, ["board", "main"]]];
      const open = [[t.slug, ["main"]]];
      expect(await Promise.all(ROLES.map((role) => seen(t[role].browser)))).toEqual(ROLES.map((role) => (role === "owner" || role === "admin" ? all : open)));
      expect(await seen(other.owner.browser)).toEqual([[other.slug, ["main"]]]);
      await db.withTenant(t, (tx) => tx.query("INSERT INTO katodoc.workspace_members (org_id, workspace_id, user_id) VALUES ($1, $2, $3)", [t.orgId, board!.id, t.member.id]));
      expect([await seen(t.member.browser), await seen(t.viewer.browser)]).toEqual([all, open]);
      // An admin without a second factor can't open anything, and isn't shown what there would be.
      expect((await t.admin.browser.post("/me/second-factor/remove", { password: PASSWORD, code: t.admin.factor!.backupCodes[0] })).status).toBe(200);
      const again = new Browser();
      await again.signIn(t.admin.email);
      expect(await seen(again)).toEqual([[t.slug, []]]);
    });
  });

  describe("roles", () => {
    it("lets each role do what the table says, on every route of an organisation", async () => {
      expect(Object.fromEntries(ROLES.map((r) => [r, ORG_PERMISSIONS.filter((p) => canInOrg(r, p))]))).toEqual({
        owner: ["organization.see", "members.manage", "keys.manage", "workspaces.manage", "owners.manage", "log.read", "retention.manage", "organization.export", "organization.delete"],
        admin: ["organization.see", "members.manage", "keys.manage", "workspaces.manage", "log.read"], member: ["organization.see"], viewer: ["organization.see"],
      });
      const [t, other] = await Promise.all([team(), team()]);
      const key = (await t.owner.browser.post(`/o/${t.slug}/keys`, { label: "k", role: "admin", workspace: "main" })).body.key as string;
      secrets.add(key);
      const routes = authRoutes.filter((r) => r.path.startsWith("/o/"));
      expect(routes.length).toBeGreaterThan(10);
      for (const route of routes) {
        // Nothing that exists, and an empty body: allowed means "not refused", without changing anything.
        const path = route.path.replace(":org", t.slug).replace(":workspace", "main").replace(":user", "nobody").replace(":id", randomUUID());
        const name = `${route.method} ${route.path}`;
        const send = (b: Browser, headers = {}) => b.send(route.method, path, route.method === "POST" ? {} : undefined, headers);
        expect((await send(new Browser())).status, `${name} signed out`).toBe(401);
        expect((await send(other.owner.browser)).status, `${name} as another organisation's owner`).toBe(404);
        if (route.for === "member") expect((await send(new Browser(), { authorization: `Bearer ${key}`, origin: undefined })).status, `${name} with a key`).toBe(403);
        if (route.path.endsWith("/leave")) continue;
        for (const role of ROLES) {
          const { status } = await send(t[role].browser);
          const allowed = route.for !== "member" || canInOrg(role, route.permission);
          if (allowed) expect([200, 400, 404], `${name} as ${role}: ${status}`).toContain(status);
          else expect(status, `${name} as ${role}`).toBe(403);
        }
      }
      // Another organisation's address and one that doesn't exist look the same.
      const [a, b] = [await t.owner.browser.get(`/o/${other.slug}`), await t.owner.browser.get("/o/none-such")];
      expect([a.status, a.body]).toEqual([b.status, b.body]);
    });

    it("lets nobody give or take more than they have", async () => {
      const t = await team();
      const o = `/o/${t.slug}`;
      const a = t.admin.browser;
      expect((await a.post(`${o}/invites`, { email: "new@example.com", role: "owner" })).status).toBe(403);
      expect((await a.post(`${o}/members/${t.member.id}`, { role: "owner" })).status).toBe(403);
      expect((await a.post(`${o}/members/${t.admin.id}`, { role: "owner" })).status).toBe(403);
      expect((await a.post(`${o}/members/${t.owner.id}`, { role: "viewer" })).status).toBe(403);
      expect((await a.del(`${o}/members/${t.owner.id}`)).status).toBe(403);
      expect((await a.post(`${o}/keys`, { label: "k", role: "owner", workspace: "main" })).status).toBe(400);
      expect((await a.post(`${o}/members/${t.member.id}`, { role: "admin" })).status).toBe(200);
      expect(await admin("SELECT role FROM katodoc.memberships WHERE org_id = $1 AND user_id = ANY($2) ORDER BY role", [t.orgId, [t.owner.id, t.admin.id]])).toEqual([{ role: "admin" }, { role: "owner" }]);
      // The last owner stays one, however it is tried.
      for (const last of [await t.owner.browser.post(`${o}/members/${t.owner.id}`, { role: "admin" }), await t.owner.browser.post(`${o}/leave`)]) expect([last.status, last.body.code]).toEqual([409, "CONFLICT"]);
      expect((await t.owner.browser.post(`${o}/members/${t.admin.id}`, { role: "owner" })).status).toBe(200);
      expect((await t.owner.browser.post(`${o}/leave`)).status).toBe(200);
      expect((await t.owner.browser.get(o)).status).toBe(404);
      expect(await actions(t.orgId)).toEqual(["organization.create", "member.make_admin", "member.make_owner", "member.leave"]);
    });

    it("can't touch another organisation's members, invites or keys by their ids", async () => {
      const [t, other] = await Promise.all([team(), team()]);
      const o = `/o/${other.slug}`;
      const key = (await other.owner.browser.post(`${o}/keys`, { label: "k", role: "viewer", workspace: "main" })).body;
      const inv = (await other.owner.browser.post(`${o}/invites`, { email: "their@example.com", role: "member" })).body;
      const mine = t.owner.browser;
      for (const path of [`members/${other.member.id}`, `keys/${key.id}`, `invites/${inv.id}`]) {
        expect((await mine.del(`/o/${t.slug}/${path}`)).status, path).toBe(404);
        expect((await mine.del(`${o}/${path}`)).status, path).toBe(404);
      }
      expect((await mine.post(`/o/${t.slug}/members/${other.member.id}`, { role: "viewer" })).status).toBe(404);
      expect((await other.owner.browser.get(`${o}/members`)).body.members).toHaveLength(4);
      expect((await other.owner.browser.get(`${o}/keys`)).body.keys).toHaveLength(1);
      expect((await other.owner.browser.get(`${o}/invites`)).body.invites).toHaveLength(1);
    });

    it("ends a removed member's access and session at once, and names the keys they made", async () => {
      const t = await team();
      await t.admin.browser.post(`/o/${t.slug}/keys`, { label: "intranet", role: "viewer", workspace: "main" });
      await t.admin.browser.post(`/o/${t.slug}/invites`, { email: "friend@example.com", role: "admin" });
      const token = await mailTo("invite", "friend@example.com");
      const removed = await t.owner.browser.del(`/o/${t.slug}/members/${t.admin.id}`);
      expect(removed.body.keysToReview).toEqual([{ id: expect.any(String), label: "intranet" }]);
      expect((await t.admin.browser.get(`/o/${t.slug}`)).status).toBe(401);
      await t.admin.browser.signIn(t.admin.email);
      await t.admin.browser.post("/auth/code", { code: appCode(t.admin.factor!.uri) });
      expect((await t.admin.browser.get(`/o/${t.slug}`)).status).toBe(404);
      // An invite they left behind would let them back in.
      expect((await new Browser().post("/invites/accept", { token, name: "Friend", password: PASSWORD })).status).toBe(404);
    });

    it("checks the role again when the change is made, whatever it was when the request came in", async () => {
      const t = await team();
      const as = (userId: string) => ({ orgId: t.orgId, userId, actor: { type: "user" as const, id: userId } });
      const key = { label: "k", role: "viewer" as const, workspace: "main", days: 1 };
      const stranger = await person();
      for (const [who, code] of [[t.member.id, "FORBIDDEN"], [t.viewer.id, "FORBIDDEN"], [stranger.id, "NOT_FOUND"]] as const) {
        await expect(createKey(db, as(who), key)).rejects.toMatchObject({ code });
        await expect(listMembers(db, as(who))).rejects.toMatchObject({ code });
        await expect(listWorkspaces(db, as(who))).rejects.toMatchObject({ code });
        await expect(createWorkspace(db, as(who), { name: "Mine", access: "organization" })).rejects.toMatchObject({ code });
        await expect(changeWorkspace(db, as(who), "main", { name: "Mine", access: "organization" })).rejects.toMatchObject({ code });
      }
      expect(await admin("SELECT 1 FROM katodoc.api_keys WHERE org_id = $1", [t.orgId])).toEqual([]);
      expect(await admin("SELECT name FROM katodoc.workspaces WHERE org_id = $1", [t.orgId])).toEqual([{ name: "Main" }]);
    });

    it("decides by the role at that moment, when two admins demote each other", async () => {
      const t = await team();
      for (let i = 0; i < 10; i++) {
        await admin("UPDATE katodoc.memberships SET role = 'owner' WHERE org_id = $1 AND user_id = ANY($2)", [t.orgId, [t.owner.id, t.admin.id]]);
        const both = await Promise.all([
          t.owner.browser.post(`/o/${t.slug}/members/${t.admin.id}`, { role: "viewer" }),
          t.admin.browser.post(`/o/${t.slug}/members/${t.owner.id}`, { role: "viewer" }),
        ]);
        expect(both.map((a) => a.status).sort()).toEqual([200, 403]);
      }
    });
  });

  describe("workspaces", () => {
    const list = async (t: { slug: string; owner: { browser: Browser } }) => (await t.owner.browser.get(`/o/${t.slug}/workspaces`)).body.workspaces;
    const open = async (who: { browser: Browser }) => (await who.browser.get("/me")).body.organizations[0].workspaces.map((w: any) => w.address).sort();

    it("are made and changed by owners and admins, open to everybody or to the people they choose", async () => {
      const t = await team();
      const o = `/o/${t.slug}/workspaces`;
      const [main, everybody] = [{ address: "main", name: "Main", access: "organization", people: [] }, { address: "tenders", name: "Tenders", access: "organization", people: [] }];
      const mia = { id: t.member.id, name: "member" };
      const vic = { id: t.viewer.id, name: "viewer" };
      expect((await t.admin.browser.post(o, { name: " Tenders ", access: "organization" })).body).toEqual({ address: "tenders", name: "Tenders" });
      expect((await t.owner.browser.post(o, { name: "Čačić & Sons", access: "restricted", people: [t.member.id, t.member.id] })).body).toEqual({ address: "cacic-sons", name: "Čačić & Sons" });
      const sons = { address: "cacic-sons", name: "Čačić & Sons", access: "restricted", people: [mia] };
      // In which order depends on the database's language.
      const all = await list(t);
      expect(all).toHaveLength(3);
      expect(all).toEqual(expect.arrayContaining([main, everybody, sons]));
      expect(await Promise.all(ROLES.map((r) => open(t[r])))).toEqual([["cacic-sons", "main", "tenders"], ["cacic-sons", "main", "tenders"], ["cacic-sons", "main", "tenders"], ["main", "tenders"]]);

      // Somebody else instead, and a new name; its address stays.
      expect((await t.admin.browser.post(`${o}/cacic-sons`, { name: "Sons", access: "restricted", people: [t.viewer.id] })).body).toEqual({ status: "ok" });
      expect((await list(t)).find((w: any) => w.address === "cacic-sons")).toEqual({ ...sons, name: "Sons", people: [vic] });
      expect([await open(t.member), await open(t.viewer)]).toEqual([["main", "tenders"], ["cacic-sons", "main", "tenders"]]);
      // Open to all, and closed again: nobody is let back in from an earlier list.
      await t.owner.browser.post(`${o}/cacic-sons`, { name: "Sons", access: "organization" });
      expect(await open(t.member)).toContain("cacic-sons");
      await t.owner.browser.post(`${o}/cacic-sons`, { name: "Sons", access: "restricted", people: [] });
      expect([await open(t.member), await open(t.viewer), await open(t.admin)]).toEqual([["main", "tenders"], ["main", "tenders"], ["cacic-sons", "main", "tenders"]]);

      const entries = (await t.owner.browser.get(`/o/${t.slug}/log`)).body.entries.reverse().slice(1).map((e: any) => [e.action, e.actor.name, e.resource.name, e.resource.workspace]);
      expect(entries).toEqual([
        ["workspace.create", "admin", "Tenders", undefined],
        ["workspace.create", "owner", "Sons", undefined], ["workspace.restrict", "owner", "Sons", undefined], ["workspace.add_person", "owner", "member", "Sons"],
        ["workspace.rename", "admin", "Sons", undefined], ["workspace.remove_person", "admin", "member", "Sons"], ["workspace.add_person", "admin", "viewer", "Sons"],
        ["workspace.open", "owner", "Sons", undefined], ["workspace.restrict", "owner", "Sons", undefined],
      ]);
    });

    it("write nothing down when nothing was changed", async () => {
      const t = await team();
      const o = `/o/${t.slug}/workspaces`;
      const same = { name: "Board", access: "restricted", people: [t.member.id] };
      await t.owner.browser.post(o, same);
      const before = await actions(t.orgId);
      expect((await t.owner.browser.post(`${o}/board`, same)).status).toBe(200);
      expect((await t.owner.browser.post(`${o}/main`, { name: "Main", access: "organization" })).status).toBe(200);
      expect(await actions(t.orgId)).toEqual(before);
    });

    it("take only members of the organisation, a name of their own and all that is asked for, or change nothing", async () => {
      const [t, other] = await Promise.all([team(), team()]);
      const o = `/o/${t.slug}/workspaces`;
      const b = t.owner.browser;
      await b.post(o, { name: "Board", access: "restricted", people: [t.member.id] });
      const before = [await list(t), await actions(t.orgId)];
      const refused: [string, unknown, number][] = [
        [o, { name: "New", access: "restricted", people: [t.member.id, other.member.id] }, 400],
        [`${o}/board`, { name: "Changed", access: "restricted", people: [other.member.id] }, 400],
        [`${o}/board`, { name: "Board", access: "restricted" }, 400], // whom, is not said
        [`${o}/board`, { name: "Board", access: "organization", people: [t.member.id] }, 400],
        [`${o}/board`, { access: "organization" }, 400],
        [o, { name: "New" }, 400],
        [o, { name: "  ", access: "organization" }, 400],
        [o, { name: "x".repeat(101), access: "organization" }, 400],
        [o, { name: "New", access: "organization", address: "main" }, 400],
        [o, { name: "bOARD", access: "organization" }, 409],
        [`${o}/main`, { name: "Board", access: "organization" }, 409],
        [`${o}/none`, { name: "None", access: "organization" }, 404],
      ];
      for (const [path, body, status] of refused) expect((await b.post(path, body)).status, `${path} ${JSON.stringify(body)}`).toBe(status);
      // Another organisation's workspace has the same address, and isn't touched.
      await other.owner.browser.post(`/o/${other.slug}/workspaces`, { name: "Board", access: "organization" });
      expect([await list(t), await actions(t.orgId)]).toEqual(before);
      await b.post(`${o}/board`, { name: "Ours", access: "restricted", people: [] });
      expect((await list(other)).map((w: any) => [w.name, w.access])).toEqual([["Board", "organization"], ["Main", "organization"]]);
    });

    it("lose whoever leaves the organisation from their lists", async () => {
      const t = await team();
      await t.owner.browser.post(`/o/${t.slug}/workspaces`, { name: "Board", access: "restricted", people: [t.member.id, t.viewer.id] });
      expect((await t.owner.browser.del(`/o/${t.slug}/members/${t.member.id}`)).status).toBe(200);
      expect((await list(t))[0].people).toEqual([{ id: t.viewer.id, name: "viewer" }]);
    });

    it("get one name and address each when many are made at once, and there is an end to them", async () => {
      const t = await team();
      // By two people: requests of one person wait for each other anyway.
      const by = [t.owner.id, t.admin.id].map((id) => ({ orgId: t.orgId, userId: id, actor: { type: "user" as const, id } }));
      const make = (name: string, i: number) => createWorkspace(db, by[i % 2]!, { name, access: "organization" }).then((w) => w.address, (e: AppError) => e.code);
      expect((await Promise.all(["Board", "Board", "Board!", "Board?"].map(make))).sort()).toEqual(["CONFLICT", "board", "board-2", "board-3"]);
      await admin("INSERT INTO katodoc.workspaces (org_id, slug, name) SELECT $1, 'w' || n, 'W' || n FROM generate_series(1, $2) n", [t.orgId, MOST_WORKSPACES - 5]);
      expect((await Promise.all(["One", "Two"].map(make))).filter((x) => x === "LIMIT_REACHED")).toHaveLength(1);
      expect(await list(t)).toHaveLength(MOST_WORKSPACES);
    });

    it("have an address the database takes, whatever they are called", async () => {
      const taken = new Set(["workspace", "board", "board-2"]);
      const names = { "Board": "board-3", "Đuro Đaković d.d.": "duro-dakovic-d-d", "Straße 5": "strasse-5", "合同": "workspace-2", "!!!": "workspace-2", "-a-": "a", [`${"ab ".repeat(33)}`]: "ab-ab-ab-ab-ab-ab-ab-ab-ab-ab-ab-ab" };
      for (const [name, address] of Object.entries(names)) {
        expect(addressFor(name, taken), name).toBe(address);
        expect(address).toMatch(/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/);
      }
    });
  });

  describe("invites", () => {
    it("makes an account for the invited address, once", async () => {
      const t = await team();
      const email = `new${++count}@example.com`;
      const made = await t.admin.browser.post(`/o/${t.slug}/invites`, { email: email.toUpperCase(), role: "member" });
      expect(made.body).toEqual({ id: expect.any(String), email, role: "member", expiresAt: expect.any(String), emailed: true });
      expect(Date.parse(made.body.expiresAt) - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
      const token = await mailTo("invite", email);
      expect(JSON.stringify(made.body)).not.toContain(token);
      const b = new Browser();
      expect((await b.post("/invites/look", { token })).body).toEqual({ organization: expect.stringMatching(/^Org/), email, role: "member", hasAccount: false });
      expect((await b.post("/invites/accept", { token })).status).toBe(400);
      expect((await b.post("/invites/accept", { token, name: "Nia", password: "short" })).status).toBe(400);
      expect((await b.post("/invites/accept", { token, name: "Nia", password: PASSWORD, role: "owner" })).status).toBe(400);
      expect((await b.post("/invites/accept", { token, name: "Nia", password: PASSWORD })).body).toEqual({ status: "ok", role: "member", secondFactorNeeded: false });
      expect((await b.get("/me")).body).toMatchObject({ name: "Nia", email, organizations: [{ address: t.slug, role: "member" }] });
      for (const again of [new Browser(), b]) expect((await again.post("/invites/accept", { token, name: "Nia", password: PASSWORD })).status).toBe(404);
      const log = await admin("SELECT actor_id, action, host(ip) AS ip, user_agent, request_id FROM katodoc.audit_logs WHERE org_id = $1 AND action LIKE 'invite%' ORDER BY seq", [t.orgId]);
      expect(log.map((l) => l["action"])).toEqual(["invite.create", "invite.accept"]);
      expect(log[0]).toMatchObject({ actor_id: t.admin.id, ip: "198.51.100.7", user_agent: "test browser", request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    });

    it("is only for the person it names", async () => {
      const t = await team();
      const [invited, other] = [await person(), await person()];
      await t.owner.browser.post(`/o/${t.slug}/invites`, { email: invited.email, role: "admin" });
      const token = await mailTo("invite", invited.email);
      const b = new Browser();
      await b.signIn(other.email);
      expect((await b.post("/invites/accept", { token })).status).toBe(403);
      // Somebody who has the link but not the account can't take it over with a new password.
      expect((await new Browser().post("/invites/accept", { token, name: "Thief", password: "my own long password" })).body.code).toBe("SIGN_IN_FIRST");
      await b.signIn(invited.email);
      expect((await b.post("/invites/accept", { token })).body).toEqual({ status: "ok", role: "admin", secondFactorNeeded: true });
      expect((await t.owner.browser.post(`/o/${t.slug}/invites`, { email: invited.email, role: "owner" })).status).toBe(409);
    });

    it("stops working when it is withdrawn, replaced, too old, or its sender lost the right", async () => {
      const t = await team();
      const o = `/o/${t.slug}`;
      const ask = async (from: Browser) => { const email = `i${++count}@example.com`; const { body } = await from.post(`${o}/invites`, { email, role: "viewer" }); return { id: body.id as string, email, token: await mailTo("invite", email) }; };
      const [withdrawn, replaced, old, orphan] = [await ask(t.owner.browser), await ask(t.owner.browser), await ask(t.owner.browser), await ask(t.admin.browser)];
      expect((await t.owner.browser.del(`${o}/invites/${withdrawn.id}`)).status).toBe(200);
      expect((await t.owner.browser.del(`${o}/invites/${withdrawn.id}`)).status).toBe(404);
      mails = [];
      await t.owner.browser.post(`${o}/invites`, { email: replaced.email, role: "member" });
      const newer = await mailTo("invite", replaced.email);
      await admin("UPDATE katodoc.invites SET expires_at = now() - interval '1 second' WHERE id = $1", [old.id]);
      await t.owner.browser.post(`${o}/members/${t.admin.id}`, { role: "member" });
      const bodies = [];
      for (const { token } of [withdrawn, replaced, old, orphan, { token: "made-up" }]) {
        const a = await new Browser().post("/invites/accept", { token, name: "N", password: PASSWORD });
        expect(a.status).toBe(404);
        bodies.push(a.body);
      }
      expect(new Set(bodies.map((x) => JSON.stringify(x))).size).toBe(1);
      expect((await t.owner.browser.get(`${o}/invites`)).body.invites.map((i: { email: string }) => i.email)).toEqual([replaced.email]);
      expect((await new Browser().post("/invites/accept", { token: newer, name: "N", password: PASSWORD })).body.role).toBe("member");
    });

    it("lets one of two through who accept at the same moment", async () => {
      const t = await team();
      const p = await person();
      await t.owner.browser.post(`/o/${t.slug}/invites`, { email: p.email, role: "viewer" });
      const token = await mailTo("invite", p.email);
      const two = [new Browser(), new Browser()];
      for (const b of two) await b.signIn(p.email);
      expect((await Promise.all(two.map((b) => b.post("/invites/accept", { token })))).map((a) => a.status).sort()).toEqual([200, 404]);
    });

    it("says so when the email can't be sent", async () => {
      const t = await team();
      mailWorks = false;
      expect((await t.owner.browser.post(`/o/${t.slug}/invites`, { email: "far@example.com", role: "viewer" })).body.emailed).toBe(false);
    });

    it("opens an organisation for its first owner, or changes nothing if the email fails", async () => {
      const input = { slug: `first-${++count}`, name: "First d.o.o.", ownerEmail: `first${count}@example.com` };
      let token = "";
      const deliver = async (i: { token: string }) => void secrets.add((token = i.token));
      await expect(openOrganization(db, input, operator, async () => { throw new Error("no connection"); })).rejects.toThrow("no connection");
      expect(await admin("SELECT 1 FROM katodoc.organizations WHERE slug = $1", [input.slug])).toEqual([]);
      expect(await openOrganization(db, input, operator, deliver)).toEqual({ created: true });
      const lost = token;
      expect(await openOrganization(db, input, operator, deliver)).toEqual({ created: false });
      expect((await new Browser().post("/invites/accept", { token: lost, name: "F", password: PASSWORD })).status).toBe(404);
      const b = new Browser();
      expect((await b.post("/invites/accept", { token, name: "F", password: PASSWORD })).body).toEqual({ status: "ok", role: "owner", secondFactorNeeded: true });
      // From here on it belongs to them: the operator can't invite another owner.
      await expect(openOrganization(db, input, operator, deliver)).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await b.get(`/o/${input.slug}`)).body.code).toBe("SECOND_FACTOR_NEEDED");
      await secondFactor(b);
      expect((await b.get(`/o/${input.slug}`)).body).toEqual({ address: input.slug, name: "First d.o.o.", role: "owner", daysKept: { questions: 365, records: 0, securityLog: 0 } });
    });
  });

  describe("access keys", () => {
    const withKey = (key: string, method: string, path: string, b = new Browser()) => b.send(method, path, method === "POST" ? {} : undefined, { authorization: `Bearer ${key}`, origin: undefined });

    it("work in their own workspace only, with their own role, and can't manage anything", async () => {
      const [t, other] = await Promise.all([team(), team()]);
      const made = (await t.admin.browser.post(`/o/${t.slug}/keys`, { label: "intranet", role: "admin", workspace: "main", days: 30 })).body;
      secrets.add(made.key);
      expect(made.key).toMatch(/^katodoc_[\w-]{43}$/);
      await db.withTenant(t, (tx) => tx.query("INSERT INTO katodoc.workspaces (org_id, slug, name) VALUES ($1, 'second', 'Second')", [t.orgId]));
      expect((await withKey(made.key, "GET", "/me")).body).toEqual({ key: { label: "intranet", role: "admin" } });
      expect((await withKey(made.key, "GET", `/o/${t.slug}/w/main`)).body).toEqual({ organization: t.slug, workspace: "main", role: "admin" });
      for (const path of [`/o/${t.slug}/w/second`, `/o/${other.slug}/w/main`, "/o/none/w/main"]) expect((await withKey(made.key, "GET", path)).status, path).toBe(404);
      expect((await withKey(made.key, "POST", `/o/${t.slug}/keys`)).status).toBe(403);
      expect((await withKey(made.key, "POST", "/me/password")).status).toBe(403);
      // A wrong key with a good cookie is a wrong key; a good key doesn't borrow the cookie's rights.
      expect((await withKey("katodoc_nope", "GET", "/me", t.owner.browser)).status).toBe(401);
      expect((await withKey(made.key, "GET", `/o/${t.slug}/members`, t.owner.browser)).status).toBe(403);

      const [listed] = (await t.owner.browser.get(`/o/${t.slug}/keys`)).body.keys;
      expect(listed).toMatchObject({ id: made.id, label: "intranet", role: "admin", workspace: "main", lastUsedAt: expect.any(String) });
      expect(JSON.stringify(listed)).not.toContain(made.key.slice(8, 20));
      expect((await t.owner.browser.del(`/o/${t.slug}/keys/${made.id}`)).status).toBe(200);
      expect((await withKey(made.key, "GET", "/me")).status).toBe(401);
      expect(await actions(t.orgId)).toEqual(["organization.create", "api_key.create", "api_key.revoke"]);
    });
    it("end on their date", async () => {
      const t = await team();
      const { key, id } = (await t.owner.browser.post(`/o/${t.slug}/keys`, { label: "ci", role: "viewer", workspace: "main" })).body;
      secrets.add(key);
      expect((await withKey(key, "GET", "/me")).status).toBe(200);
      await admin("UPDATE katodoc.api_keys SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
      expect((await withKey(key, "GET", "/me")).status).toBe(401);
      expect((await t.owner.browser.post(`/o/${t.slug}/keys`, { label: "ci", role: "viewer", workspace: "none" })).status).toBe(404);
    });
  });

  // Last, so that it looks at what all the others left behind.
  it("leaves no password, code, link or key in the database or the logs, and calls nobody outside", async () => {
    const tables = await admin<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname LIKE 'katodoc%'");
    expect(tables.length).toBeGreaterThan(15);
    const stored = (await Promise.all(tables.map(({ t }) => admin(`SELECT to_jsonb(x)::text AS row FROM ${t} x`)))).flat().map((r) => r["row"]).join("\n");
    expect(stored.length).toBeGreaterThan(10_000);
    const written = logs.join("\n");
    expect(secrets.size).toBeGreaterThan(50);
    for (const s of secrets) {
      expect(stored.includes(s), "in the database").toBe(false);
      expect(written.includes(s), "in the logs").toBe(false);
    }
    expect(written).not.toMatch(/@example\.com/);
    expect(logs.filter((l) => l.includes('"level":"error"') && !l.includes("email not sent"))).toEqual([]);
    expect(outside).not.toHaveBeenCalled();
  });
});
