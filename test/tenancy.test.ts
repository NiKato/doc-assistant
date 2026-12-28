import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiHandler } from "../server/app";
import { loadServerConfig } from "../server/config";
import { routes } from "../server/routes";
import { matchPath } from "../server/routes/route";
import { loadConfig } from "../src/config";
import { createService, type KnowledgeService } from "../src/service";
import type { WorkspaceRef } from "../src/tenancy/context";
import { workspaceConfig } from "../src/tenancy/layout";
import { can, PERMISSIONS, ROLES } from "../src/tenancy/permissions";
import { WorkspaceRegistry } from "../src/tenancy/registry";
import { FakeLlm } from "./helpers";

const USER = "user-key-0123456789abcdefghij";
const ADMIN = "admin-key-0123456789abcdefghij";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tenancy-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const base = (env: Record<string, string> = {}) =>
  loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local", DOCS_DIR: join(dir, "docs"), INDEX_PATH: join(dir, "index.json"),
    TRACE_LOG_PATH: join(dir, "traces.jsonl"), INGEST_REPORT_DIR: join(dir, "reports"), AUDIT_LOG_DIR: join(dir, "audit"), ...env });

describe("routes and who may call them", () => {
  let server: Server;
  let url: string;
  beforeEach(async () => {
    const app = base();
    const service = createService(app, { llm: new FakeLlm([]) });
    const config = loadServerConfig(app, { API_KEYS: `anna:${USER}`, ADMIN_API_KEYS: `ops:${ADMIN}`, EVALS_DIR: join(dir, "evals") });
    server = createServer(createApiHandler({ service, app, server: config, checkLlm: async () => true, log: () => {} }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise((r) => server.close(r)));
  const status = async (method: string, path: string, key?: string) =>
    (await fetch(url + path.replace(":id", "00000000-0000-4000-8000-000000000000"), { method, headers: key ? { authorization: `Bearer ${key}` } : {} })).status;

  it("turns everyone without a key away from every route but /health", async () => {
    expect(routes.filter((r) => r.permission === "public").map((r) => r.path)).toEqual(["/health"]);
    for (const r of routes.filter((r) => r.permission !== "public")) {
      expect(`${r.method} ${r.path} ${await status(r.method, r.path)}`).toBe(`${r.method} ${r.path} 401`);
      expect(`${r.method} ${r.path} ${await status(r.method, r.path, "wrong-key-0123456789abcdef")}`).toBe(`${r.method} ${r.path} 401`);
    }
  });

  it("holds every route to its permission: under /admin for admin keys, the rest for every key", async () => {
    for (const r of routes) {
      const refused = (await status(r.method, r.path, USER)) === 403;
      expect(`${r.method} ${r.path} ${refused}`).toBe(`${r.method} ${r.path} ${r.path.startsWith("/admin/")}`);
      expect([401, 403, 405, 500]).not.toContain(await status(r.method, r.path, ADMIN));
    }
  });

  it("has each route once, and says which methods a path takes", async () => {
    const names = routes.map((r) => `${r.method} ${r.path}`);
    expect(new Set(names).size).toBe(names.length);
    const res = await fetch(`${url}/admin/documents`, { headers: { authorization: `Bearer ${ADMIN}` } });
    expect([res.status, res.headers.get("allow")]).toEqual([405, "POST, DELETE"]);
    expect(await status("GET", "/records/a/b/c", USER)).toBe(404);
    expect(await status("GET", "/extract/kinds/", USER)).toBe(200);
  });

  it("matches a path part by part", () => {
    expect(matchPath("/records/:id/changes", "/records/7/changes")).toEqual({ id: "7" });
    for (const p of ["/records//changes", "/records/7", "/records/7/changes/x"]) expect(matchPath("/records/:id/changes", p)).toBeUndefined();
  });

  it("gives each role what the table says", () => {
    const table = Object.fromEntries(ROLES.map((role) => [role, PERMISSIONS.filter((p) => can({ role, operator: false }, p))]));
    const all = ["read", "extract", "documents.manage", "register.manage", "audit.read"];
    expect(table).toEqual({ owner: all, admin: all, member: ["read", "extract"], viewer: ["read"] });
    // Running the installation's test sets goes with no role, not even owner.
    expect(can({ role: "owner", operator: false }, "tests.run")).toBe(false);
    expect(can({ role: "viewer", operator: true }, "tests.run")).toBe(true);
  });
});

describe("open workspaces", () => {
  const ref = (workspaceId: string, orgId = "a"): WorkspaceRef => ({ orgId, workspaceId });
  const name = (r: WorkspaceRef) => `${r.orgId}/${r.workspaceId}`;

  it("opens each once, also for requests that arrive together", async () => {
    const opened: string[] = [];
    const reg = new WorkspaceRegistry(async (r) => (opened.push(name(r)), { name: name(r) }), { max: 5 });
    const [x, y, z] = await Promise.all([reg.use(ref("1"), (w) => w), reg.use(ref("1"), (w) => w), reg.use(ref("1", "b"), (w) => w)]);
    expect(x).toBe(y);
    expect(z!.name).toBe("b/1");
    expect(opened).toEqual(["a/1", "b/1"]);
  });

  it("closes the one unused for longest, but none that is in use or busy", async () => {
    const opened: string[] = [];
    const busy = new Set<string>();
    const reg = new WorkspaceRegistry((r) => (opened.push(name(r)), name(r)), { max: 2, busy: (w) => busy.has(w) });
    const touch = (...ids: string[]) => ids.reduce<Promise<unknown>>((p, id) => p.then(() => reg.use(ref(id), () => undefined)), Promise.resolve());
    await touch("1", "2", "1", "3"); // 2 goes: 1 was used since
    await touch("1");
    expect(opened).toEqual(["a/1", "a/2", "a/3"]);

    busy.add("a/3");
    let done!: () => void;
    const running = reg.use(ref("1"), () => new Promise<void>((r) => (done = r)));
    await touch("4"); // 1 has a request and 3 a job
    await touch("1", "3");
    expect(opened).toEqual(["a/1", "a/2", "a/3", "a/4"]);
    busy.clear();
    done();
    await running;
    await touch("5");
    expect(reg.size).toBe(2);
  });

  it("tries again after a workspace couldn't be opened", async () => {
    let fail = true;
    const reg = new WorkspaceRegistry(() => { if (fail) throw new Error("no"); return "ok"; }, { max: 2 });
    await expect(reg.use(ref("1"), (w) => w)).rejects.toThrow("no");
    fail = false;
    expect(await reg.use(ref("1"), (w) => w)).toBe("ok");
  });
});

describe("two clients in one process", () => {
  const says = (days: number) => ({ interpretations: ["x"], status: "answered", answer: `${days} days.`, citations: [{ chunk_id: "policies/leave.md#0", quote: `Employees get ${days} days of leave.` }], clarifying_question: null, missing_information: null });
  const policy = (days: number) => ({ title: "Leave", owner_team: null, effective_date: null, applies_to: [], obligations: [{ requirement: "Leave", deadline: null, evidence: `Employees get ${days} days of leave.`, who: null }], contact_email: null });

  it("share nothing: same file names, same question, same person", async () => {
    const llms: Record<string, FakeLlm> = { acme: new FakeLlm([says(21), policy(21), policy(21)]), birch: new FakeLlm([says(34), policy(34), policy(34)]) };
    const root = join(dir, "orgs");
    const reg = new WorkspaceRegistry<KnowledgeService>((r) => createService(workspaceConfig(base(), root, r), { llm: llms[r.orgId] }), { max: 5 });
    const at = (orgId: string) => ({ orgId, workspaceId: "main" });
    const anna = { userId: "anna" };
    const question = "How many days of leave do employees get?";

    for (const [org, days] of [["acme", 21], ["birch", 34]] as const) {
      await reg.use(at(org), async (svc) => {
        await svc.uploadDocument("policies/leave.md", Buffer.from(`# Leave\n\nEmployees get ${days} days of leave.`), anna);
        expect(await svc.ask(question, anna)).toMatchObject({ answer: `${days} days.` });
        await svc.readObligations("policies/leave.md", anna);
        const result = await svc.extractBytes("policy", Buffer.from(`Employees get ${days} days of leave.`), "leave.txt", anna);
        await svc.saveRecord({ kind: "policy", file: "leave.txt", result }, anna);
      });
    }
    for (const [org, days] of [["acme", 21], ["birch", 34]] as const) {
      await reg.use(at(org), async (svc) => {
        expect(await svc.ask(question, anna)).toMatchObject({ answer: `${days} days.`, reused: {} });
        expect((await svc.obligations()).map((d) => d.lines!.map((l) => l.quote))).toEqual([[`Employees get ${days} days of leave.`]]);
        const mine = await svc.savedRecords(anna);
        expect(mine).toHaveLength(1);
        const other = org === "acme" ? "birch" : "acme";
        const theirs = await reg.use(at(other), (s) => s.savedRecords(anna));
        await expect(svc.savedRecord(theirs[0]!.id, anna)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
      // Everything written for one client, whatever the file: not a word of the other's.
      const files = (await readdir(join(root, org), { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
      const text = (await Promise.all(files.map((f) => readFile(join(f.parentPath, f.name), "utf8")))).join("\n");
      expect(text).toContain(`${days} days`);
      expect(text).not.toContain(`${days === 21 ? 34 : 21} days`);
    }
    expect((await readdir(dir)).sort()).toEqual(["orgs"]); // and nothing outside their folders

    // Deleting in one leaves the other as it was.
    await reg.use(at("acme"), (svc) => svc.deleteDocument("policies/leave.md", anna));
    expect(await reg.use(at("birch"), (svc) => svc.documentCount())).toBe(1);
    expect((await reg.use(at("birch"), (svc) => svc.obligations()))[0]!.lines).toHaveLength(1);
  });

  it("have different hashes for the same question, and no path outside their folder", () => {
    const config = base({ AUDIT_LOG_CONTENT: "hashed", AUDIT_HASH_SECRET: "s".repeat(32) });
    const secret = (orgId: string) => workspaceConfig(config, "/x", { orgId, workspaceId: "main" }).audit.hashSecret;
    expect(secret("acme")).not.toBe(secret("birch"));
    expect(secret("acme")).toBe(secret("acme"));
    for (const id of ["..", "", "a/b", "A", ".hidden", "a\u0000b", "-x"]) {
      expect(() => workspaceConfig(config, "/x", { orgId: id, workspaceId: "main" })).toThrow();
      expect(() => workspaceConfig(config, "/x", { orgId: "acme", workspaceId: id })).toThrow();
    }
    // Every path setting there is, so a new one can't be forgotten: only shared settings may stay the same.
    const own = workspaceConfig(config, "/x", { orgId: "acme", workspaceId: "main" });
    const paths = (o: object): string[] => Object.values(o).flatMap((v) => (typeof v === "string" ? (v.includes(dir) || /^(logs|data)\//.test(v) ? [v] : []) : v && typeof v === "object" ? paths(v) : []));
    expect(paths(config).length).toBeGreaterThan(5);
    expect(paths(own)).toEqual([]);
  });
});
