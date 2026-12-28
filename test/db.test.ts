import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseUrls } from "../src/config";
import { checkedUrl } from "../src/db/connection";
import { type Database, openDatabase, type Tx } from "../src/db/database";
import { migrate } from "../src/db/migrate";
import { createOrganization } from "../src/tenancy/organizations";
import { recordEvent } from "../src/tenancy/securityLog";
import { postgresBin, startPostgres, type TestServer } from "./postgres";

const MIGRATIONS = join(import.meta.dirname, "../db/migrations");
const bin = postgresBin();
if (!bin) console.warn("PostgreSQL is not installed here: the database tests are skipped, not passed.");

describe("the database address", () => {
  const check = (url: string) => checkedUrl(url, "DATABASE_URL");
  it("takes a local address, and one elsewhere only with a checked certificate", () => {
    for (const ok of ["postgresql://u:p@localhost/db", "postgres://u@127.0.0.1:5433/db", "postgresql://u@localhost/db?host=/tmp/s", "postgresql://u:p@db.example.com/db?sslmode=verify-full"]) expect(check(ok)).toBe(ok);
    for (const bad of ["postgresql://u:secret@db.example.com/db", "postgresql://u:secret@db.example.com/db?sslmode=no-verify", "postgresql://u:secret@db.example.com/db?sslmode=disable", "postgresql://u:secret@localhost/db?host=db.example.com"]) {
      expect(() => check(bad), bad).toThrow(/verify-full/);
    }
  });
  it("refuses one with parts left out, and never repeats the password", () => {
    for (const bad of ["postgresql://localhost/db", "postgresql://u:secret@localhost", "postgresql://u:secret@localhost/", "mysql://u:secret@localhost/db", "u:secret@localhost", ""]) {
      const err = (() => { try { check(bad); } catch (e) { return e as Error; } })();
      expect(err, bad).toMatchObject({ code: "CONFIG" });
      expect(err!.message).not.toContain("secret");
    }
  });
  it("isn't needed for a single install", () => {
    expect(databaseUrls({ DATABASE_URL: " " })).toEqual({ url: undefined, adminUrl: undefined });
  });
});

describe.skipIf(!bin)("the database", () => {
  let pgServer: TestServer;
  let db: Database;
  /** One connection only: what one transaction leaves behind, the next would find. */
  let narrow: Database;
  let a: { orgId: string; workspaceId: string };
  let b: { orgId: string; workspaceId: string };
  const operator = { type: "operator", id: "test" } as const;
  const admin = <R = Record<string, any>>(sql: string, values?: unknown[]) => pgServer.admin<R>("kd", sql, values);

  /** A row in every table, for one organisation. */
  async function fill(ref: { orgId: string; workspaceId: string }) {
    const { orgId, workspaceId } = ref;
    await db.withTenant(ref, async (tx) => {
      await tx.query("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, 'mia', 'member'), ($1, 'vic', 'viewer')", [orgId]);
      await tx.query("INSERT INTO katodoc.workspace_members VALUES ($1, $2, 'mia')", [orgId, workspaceId]);
      await tx.query("INSERT INTO katodoc.invites (org_id, email, role, token_hash, invited_by, expires_at) VALUES ($1, 'new@example.com', 'member', $2, 'x', now() + interval '1 day')", [orgId, randomBytes(32)]);
      await tx.query("INSERT INTO katodoc.api_keys (org_id, workspace_id, label, role, key_hash, created_by) VALUES ($1, $2, 'k', 'member', $3, 'x')", [orgId, workspaceId, randomBytes(32)]);
      await tx.query("INSERT INTO katodoc.org_keys (org_id, version, provider, provider_key_id, wrapped) VALUES ($1, 1, 'file', 'id', 'w')", [orgId]);
      const [doc] = await tx.query<{ id: string }>("INSERT INTO katodoc.documents (org_id, workspace_id, source, status) VALUES ($1, $2, 'policies/travel.pdf', 'ready') RETURNING id", [orgId, workspaceId]);
      await tx.query("INSERT INTO katodoc.document_versions (org_id, document_id, version, sha256, bytes, uploaded_by) VALUES ($1, $2, 1, $3, 5, 'x')", [orgId, doc!.id, randomBytes(32)]);
      await tx.query("INSERT INTO katodoc.document_grants VALUES ($1, $2, 'mia')", [orgId, doc!.id]);
      await tx.query("INSERT INTO katodoc.org_limits (org_id, what, most) VALUES ($1, 'questions', 9)", [orgId]);
      await tx.query("INSERT INTO katodoc.usage_counters (org_id, what, month, used) VALUES ($1, 'questions', '2026-01-01', 3)", [orgId]);
      await tx.query("INSERT INTO katodoc.exports (org_id, asked_by) VALUES ($1, 'x')", [orgId]);
    });
  }
  /** Only a deleted organisation has one. These two get theirs from the administrator, to check who can see it. */
  const receipt = (orgId: string) => admin("INSERT INTO katodoc.deletion_receipts VALUES ($1, now(), now(), 1, 1, 1, 1, 0, 1)", [orgId]);

  beforeAll(async () => {
    pgServer = await startPostgres(bin!);
    // As with a hosted database: the administrator may create roles, but is no superuser.
    await pgServer.admin("postgres", "CREATE ROLE host_admin LOGIN CREATEROLE");
    await pgServer.admin("postgres", "CREATE DATABASE kd OWNER host_admin");
    await migrate(pgServer.url("host_admin", "kd"), MIGRATIONS, { apply: true });
    await admin("CREATE ROLE server LOGIN IN ROLE katodoc_app");
    await admin(`INSERT INTO katodoc_auth."user" ("id", "name", "email", "emailVerified") SELECT n, n, n || '@example.com', true FROM unnest(ARRAY['anna', 'ben', 'mia', 'vic', 'one', 'two']) n`);
    db = openDatabase(pgServer.url("server", "kd"));
    narrow = openDatabase(pgServer.url("server", "kd"), { max: 1 });
    a = await createOrganization(db, { slug: "acme", name: "Acme", ownerId: "anna" }, operator);
    b = await createOrganization(db, { slug: "birch", name: "Birch", ownerId: "ben" }, operator);
    await fill(a);
    await fill(b);
    await pgServer.admin("kd", "ALTER TABLE katodoc.deletion_receipts NO FORCE ROW LEVEL SECURITY");
    for (const o of [a, b]) await receipt(o.orgId);
    await pgServer.admin("kd", "ALTER TABLE katodoc.deletion_receipts FORCE ROW LEVEL SECURITY");
  }, 60_000);
  afterAll(async () => {
    await db?.close();
    await narrow?.close();
    await pgServer?.stop();
  });

  const tables = async () =>
    (await admin<{ name: string }>("SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'katodoc'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> 'migrations' ORDER BY 1")).map((t) => t.name);
  const orgColumn = (table: string) => (table === "organizations" ? "id" : "org_id");

  describe("rules for every table, also ones added later", () => {
    it("forces row security, on the owner too, and separates by organisation", async () => {
      const rows = await admin<{ name: string; on: boolean; policies: string[] }>(
        `SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS on,
           ARRAY(SELECT p.polname || ': ' || (SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE oid = ANY (p.polroles)) || ' ' || p.polcmd::text || ' ' || p.polpermissive || ' ' || pg_get_expr(p.polqual, p.polrelid) || ' / ' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-')
                 FROM pg_policy p WHERE p.polrelid = c.oid ORDER BY p.polname DESC) AS policies
         FROM pg_class c WHERE c.relnamespace = 'katodoc'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> 'migrations'`,
      );
      expect(rows.length).toBe(15);
      const lookup = ["organizations", "memberships", "workspaces", "workspace_members", "invites", "api_keys"];
      for (const t of rows) {
        const own = `(${orgColumn(t.name)} = katodoc.current_org())`;
        expect(t, t.name).toEqual({ name: t.name, on: true, policies: [`tenant: katodoc_app,katodoc_purge * true ${own} / ${own}`, ...(lookup.includes(t.name) ? ["lookup: katodoc_lookup r true true / -"] : [])] });
      }
    });

    it("has the organisation in every foreign key", async () => {
      const keys = await admin<{ from: string; columns: string[]; to: string }>(
        `SELECT conrelid::regclass::text AS from, confrelid::regclass::text AS to, ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid = conrelid AND attnum = ANY (conkey)) AS columns
         FROM pg_constraint WHERE contype = 'f' AND connamespace = 'katodoc'::regnamespace`,
      );
      expect(keys.length).toBeGreaterThan(10);
      // People belong to no organisation: the one link to them is who is a member.
      const people = keys.filter((k) => k.to === 'katodoc_auth."user"');
      expect(people).toEqual([{ from: "katodoc.memberships", to: 'katodoc_auth."user"', columns: ["user_id"] }]);
      for (const k of keys) if (!people.includes(k)) expect(k.columns, `${k.from} → ${k.to}`).toContain("org_id");
    });

    it("gives nobody more than planned", async () => {
      expect(await admin("SELECT proname FROM pg_proc WHERE pronamespace = 'katodoc'::regnamespace AND has_function_privilege('public', oid, 'EXECUTE')")).toEqual([]);
      // Functions that run with other rights than the caller's: the lookups and the two that delete, with a fixed search path.
      expect(await admin("SELECT proname, proowner::regrole::text AS owner, proconfig FROM pg_proc WHERE pronamespace = 'katodoc'::regnamespace AND prosecdef ORDER BY 1")).toEqual(
        [...["find_api_key", "find_every_workspace", "find_invite", "find_leaving", "find_organizations", "find_unclaimed", "find_workspace"].map((name) => [name, "katodoc_lookup"]), ["purge_log", "katodoc_purge"], ["purge_organization", "katodoc_purge"]]
          .map(([proname, owner]) => ({ proname, owner, proconfig: ["search_path=katodoc, pg_temp"] })),
      );
      expect(await admin("SELECT roleid::regrole::text AS role FROM pg_auth_members WHERE member = 'katodoc_owner'::regrole AND roleid = 'katodoc_purge'::regrole")).toEqual([]); // only while the migration ran
      expect(await admin("SELECT has_schema_privilege('katodoc_purge', 'katodoc', 'CREATE') AS can")).toEqual([{ can: false }]);
      expect(await admin("SELECT rolname FROM pg_roles WHERE rolname LIKE 'katodoc%' AND (rolsuper OR rolbypassrls OR rolcanlogin OR rolcreaterole OR rolcreatedb)")).toEqual([]);
      expect(await admin("SELECT has_schema_privilege('server', 'katodoc', 'CREATE') OR has_schema_privilege('katodoc_lookup', 'katodoc', 'CREATE') AS can")).toEqual([{ can: false }]);
      for (const t of await tables()) expect(await admin(`SELECT has_table_privilege('server', 'katodoc.${t}', 'TRUNCATE') AS can`)).toEqual([{ can: false }]);
    });
  });

  describe("one organisation", () => {
    it("sees its own rows in every table, and none of another's, without any filter in the query", async () => {
      for (const t of await tables()) {
        for (const [own, other] of [[a, b], [b, a]] as const) {
          const rows = await db.withTenant(own, (tx) => tx.query<Record<string, string>>(`SELECT * FROM katodoc.${t}`));
          expect(rows.length, t).toBeGreaterThan(0);
          expect(rows.every((r) => r[orgColumn(t)] === own.orgId), t).toBe(true);
          expect(await db.withTenant(own, (tx) => tx.query(`SELECT * FROM katodoc.${t} WHERE ${orgColumn(t)} = $1`, [other.orgId])), t).toEqual([]);
        }
      }
    });

    it("can't change, delete or add another's rows", async () => {
      const before = await Promise.all((await tables()).map((t) => admin(`SELECT * FROM katodoc.${t} WHERE ${orgColumn(t)} = $1 ORDER BY 1, 2, 3`, [b.orgId])));
      const as = (sql: string, values: unknown[] = []) => db.withTenant(a, (tx) => tx.query(sql, values));
      expect(await as("UPDATE katodoc.organizations SET name = 'x' WHERE id = $1 RETURNING id", [b.orgId])).toEqual([]);
      expect(await as("UPDATE katodoc.memberships SET role = 'owner' WHERE org_id = $1 RETURNING user_id", [b.orgId])).toEqual([]);
      expect(await as("DELETE FROM katodoc.documents WHERE org_id = $1 RETURNING id", [b.orgId])).toEqual([]);
      const denied = { code: "42501" };
      await expect(as("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, 'anna', 'owner')", [b.orgId])).rejects.toMatchObject(denied);
      await expect(as("INSERT INTO katodoc.audit_logs (org_id, actor_type, actor_id, action, outcome) VALUES ($1, 'user', 'anna', 'x.y', 'ok')", [b.orgId])).rejects.toMatchObject(denied);
      // A row can't be moved to another organisation either.
      await expect(as("UPDATE katodoc.workspaces SET org_id = $1", [b.orgId])).rejects.toMatchObject(denied);
      expect(await Promise.all((await tables()).map((t) => admin(`SELECT * FROM katodoc.${t} WHERE ${orgColumn(t)} = $1 ORDER BY 1, 2, 3`, [b.orgId])))).toEqual(before);
    });

    it("can't attach its rows to another's workspace or document", async () => {
      const [doc] = await admin<{ id: string }>("SELECT id FROM katodoc.documents WHERE org_id = $1", [b.orgId]);
      const missing = { code: "23503" }; // the same answer as for an id that doesn't exist
      for (const id of [b.workspaceId, randomUUID()]) {
        await expect(db.withTenant(a, (tx) => tx.query("INSERT INTO katodoc.documents (org_id, workspace_id, source, status) VALUES ($1, $2, 's', 'ready')", [a.orgId, id]))).rejects.toMatchObject(missing);
        await expect(db.withTenant(a, (tx) => tx.query("INSERT INTO katodoc.api_keys (org_id, workspace_id, label, role, key_hash, created_by) VALUES ($1, $2, 'k', 'admin', $3, 'x')", [a.orgId, id, randomBytes(32)]))).rejects.toMatchObject(missing);
      }
      await expect(db.withTenant(a, (tx) => tx.query("INSERT INTO katodoc.document_grants VALUES ($1, $2, 'mia')", [a.orgId, doc!.id]))).rejects.toMatchObject(missing);
      await expect(db.withTenant(a, (tx) => tx.query("INSERT INTO katodoc.workspace_members VALUES ($1, $2, 'ben')", [a.orgId, a.workspaceId]))).rejects.toMatchObject(missing); // not a member of A
    });
  });

  describe("without an organisation", () => {
    it("finds nothing in any table and can add nothing, also on a connection just used", async () => {
      const raw = new (await import("pg")).default.Client({ connectionString: pgServer.url("server", "kd") });
      await raw.connect();
      try {
        for (const prepare of ["SELECT 1", "BEGIN; SELECT set_config('app.org_id', '" + a.orgId + "', true); COMMIT"]) {
          await raw.query(prepare);
          for (const t of await tables()) expect((await raw.query(`SELECT * FROM katodoc.${t}`)).rows, t).toEqual([]);
          await expect(raw.query({ text: "INSERT INTO katodoc.organizations (id, slug, name) VALUES ($1, 'none', 'None')", values: [randomUUID()] })).rejects.toMatchObject({ code: "42501" });
        }
        await expect(raw.query("SET ROLE katodoc_owner")).rejects.toMatchObject({ code: "42501" });
        await expect(raw.query("SET ROLE katodoc_lookup")).rejects.toMatchObject({ code: "42501" });
        await expect(raw.query("ALTER TABLE katodoc.documents DISABLE ROW LEVEL SECURITY")).rejects.toMatchObject({ code: "42501" });
      } finally {
        await raw.end();
      }
    });
    it("refuses an id that isn't one", async () => {
      for (const orgId of ["", "local", `${a.orgId}' OR true`, a.orgId.toUpperCase()]) await expect(db.withTenant({ orgId }, async () => 1)).rejects.toMatchObject({ code: "INPUT" });
    });
  });

  describe("withTenant", () => {
    const count = (tx: Tx) => tx.query<{ org_id: string }>("SELECT DISTINCT org_id FROM katodoc.memberships");

    it("keeps many requests at once apart, on many connections and on one", async () => {
      for (const d of [db, narrow]) {
        await Promise.all(
          Array.from({ length: 60 }, (_, i) =>
            d.withTenant(i % 2 ? a : b, async (tx) => {
              const first = await count(tx);
              await new Promise((r) => setTimeout(r, i % 5));
              expect([first, await count(tx)]).toEqual(Array(2).fill([{ org_id: (i % 2 ? a : b).orgId }]));
            }),
          ),
        );
      }
    });

    it("undoes everything when one part fails, and the connection goes on working", async () => {
      const work = async (tx: Tx) => {
        await tx.query("INSERT INTO katodoc.workspaces (org_id, slug, name) VALUES ($1, 'half', 'Half')", [a.orgId]);
        throw new Error("stop");
      };
      await expect(narrow.withTenant(a, work)).rejects.toThrow("stop");
      // A database error that `work` swallowed must not count as success.
      await expect(narrow.withTenant(a, async (tx) => {
        await tx.query("INSERT INTO katodoc.workspaces (org_id, slug, name) VALUES ($1, 'half', 'Half')", [a.orgId]);
        await tx.query("SELECT 1/0").catch(() => undefined);
      })).rejects.toThrow();
      expect(await narrow.withTenant(a, (tx) => tx.query("SELECT slug FROM katodoc.workspaces"))).toEqual([{ slug: "main" }]);
    });

    it("can't be used after its end, take a second statement, or change the organisation unnoticed", async () => {
      let kept!: Tx;
      await narrow.withTenant(a, async (tx) => { kept = tx; });
      await expect(kept.query("SELECT 1")).rejects.toThrow(/has ended/);
      await expect(narrow.withTenant(a, (tx) => tx.query("SELECT 1; SELECT 2"))).rejects.toMatchObject({ code: "42601" });
      await expect(narrow.withTenant(a, (tx) => tx.query("SELECT set_config('app.org_id', $1, true)", [b.orgId]))).rejects.toThrow(/changed inside/);
      await expect(narrow.withTenant(a, (tx) => tx.query("COMMIT"))).rejects.toThrow(/ended/);
      // Set for the whole connection instead of the transaction: gone at the rollback too.
      await expect(narrow.withTenant(a, (tx) => tx.query("SELECT set_config('app.org_id', $1, false)", [b.orgId]))).rejects.toThrow(/changed inside/);
      expect(await narrow.withTenant(a, count)).toEqual([{ org_id: a.orgId }]);
    });
  });

  describe("lookups before the organisation is known", () => {
    it("finds a workspace only for its members, and a restricted one only for the people listed", async () => {
      expect(await db.find.workspace("anna", "acme", "main")).toEqual({ ...a, role: "owner" });
      expect(await db.find.workspace("vic", "birch", "main")).toEqual({ ...b, role: "viewer" });
      for (const [user, org, ws] of [["anna", "birch", "main"], ["anna", "acme", "none"], ["anna", "none", "main"], ["", "acme", "main"], ["%", "%", "%"]] as const) expect(await db.find.workspace(user, org, ws)).toBeUndefined();
      await db.withTenant(a, (tx) => tx.query("INSERT INTO katodoc.workspaces (org_id, slug, name, access) VALUES ($1, 'board', 'Board', 'restricted')", [a.orgId]));
      expect((await db.find.workspace("anna", "acme", "board"))?.role).toBe("owner");
      expect(await db.find.workspace("mia", "acme", "board")).toBeUndefined();
      await db.withTenant(a, (tx) => tx.query("INSERT INTO katodoc.workspace_members SELECT org_id, id, 'mia' FROM katodoc.workspaces WHERE slug = 'board'"));
      expect((await db.find.workspace("mia", "acme", "board"))?.role).toBe("member");
    });

    it("lists a person's organisations", async () => {
      expect(await db.find.organizations("mia")).toEqual([{ orgId: a.orgId, slug: "acme", name: "Acme", role: "member" }, { orgId: b.orgId, slug: "birch", name: "Birch", role: "member" }]);
      expect(await db.find.organizations("nobody")).toEqual([]);
    });

    it("finds keys and invites by their exact hash, until they are revoked, used or expired", async () => {
      const add = async (what: "key" | "invite", hash: Buffer, expires: string) =>
        db.withTenant(a, (tx) => what === "key"
          ? tx.query("INSERT INTO katodoc.api_keys (org_id, workspace_id, label, role, key_hash, created_by, expires_at) VALUES ($1, $2, 'ci', 'viewer', $3, 'anna', now() + $4::interval)", [a.orgId, a.workspaceId, hash, expires])
          : tx.query("INSERT INTO katodoc.invites (org_id, email, role, token_hash, invited_by, expires_at) VALUES ($1, 'eva@example.com', 'admin', $2, 'anna', now() + $3::interval)", [a.orgId, hash, expires]));
      const [key, oldKey, invite, oldInvite] = Array.from({ length: 4 }, () => randomBytes(32)) as [Buffer, Buffer, Buffer, Buffer];
      await add("key", key, "1 day"); await add("key", oldKey, "-1 second"); await add("invite", invite, "1 day"); await add("invite", oldInvite, "-1 second");
      expect(await db.find.apiKey(key)).toMatchObject({ ...a, role: "viewer", label: "ci" });
      expect(await db.find.invite(invite)).toMatchObject({ orgId: a.orgId, orgName: "Acme", email: "eva@example.com", role: "admin" });
      for (const wrong of [oldKey, randomBytes(32), Buffer.alloc(0)]) expect(await db.find.apiKey(wrong)).toBeUndefined();
      expect(await db.find.invite(oldInvite)).toBeUndefined();
      await db.withTenant(a, async (tx) => {
        await tx.query("UPDATE katodoc.api_keys SET revoked_at = now() WHERE key_hash = $1", [key]);
        await tx.query("UPDATE katodoc.invites SET accepted_at = now() WHERE token_hash = $1", [invite]);
      });
      expect(await db.find.apiKey(key)).toBeUndefined();
      expect(await db.find.invite(invite)).toBeUndefined();
    });
  });

  describe("owners", () => {
    it("keeps at least one, also when two remove each other at the same moment", async () => {
      const org = await createOrganization(db, { slug: "owners", name: "Owners", ownerId: "one" }, operator);
      const as = (sql: string) => db.withTenant(org, (tx) => tx.query(sql));
      const last = { code: "KD001" };
      await expect(as("DELETE FROM katodoc.memberships")).rejects.toMatchObject(last);
      await expect(as("UPDATE katodoc.memberships SET role = 'admin'")).rejects.toMatchObject(last);
      // Handing it over in one transaction works, whichever comes first.
      await db.withTenant(org, async (tx) => {
        await tx.query("UPDATE katodoc.memberships SET role = 'admin' WHERE user_id = 'one'");
        await tx.query("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, 'two', 'owner')", [org.orgId]);
      });
      for (let i = 0; i < 10; i++) {
        await as("UPDATE katodoc.memberships SET role = 'owner'");
        // Both have made their change before either is allowed to finish.
        let waiting = 0;
        let go!: () => void;
        const bothDone = new Promise<void>((r) => (go = r));
        const both = await Promise.allSettled(["one", "two"].map((u) => db.withTenant(org, async (tx) => {
          await tx.query("UPDATE katodoc.memberships SET role = 'admin' WHERE user_id = $1", [u]);
          if (++waiting === 2) go();
          await bothDone;
        })));
        expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      }
    });
    it("creates an organisation completely or not at all", async () => {
      await expect(createOrganization(db, { slug: "acme", name: "Again", ownerId: "x" }, operator)).rejects.toMatchObject({ code: "CONFLICT" });
      for (const bad of [{ slug: "No", name: "N" }, { slug: "fine-slug", name: "" }]) await expect(createOrganization(db, { ...bad, ownerId: "x" }, operator)).rejects.toMatchObject({ code: "INPUT" });
      expect(await db.find.organizations("x")).toEqual([]);
    });
  });

  describe("the security log", () => {
    const entries = (org: { orgId: string }) => db.withTenant(org, (tx) => tx.query<{ seq: string; action: string }>("SELECT seq, action FROM katodoc.audit_logs ORDER BY seq"));
    const firstError = async (org: { orgId: string }) => (await db.withTenant(org, (tx) => tx.query<{ seq: string | null }>("SELECT katodoc.audit_first_error() AS seq")))[0]!.seq;

    it("numbers and links entries written at once, and the app can't alter, remove or fake one", async () => {
      const org = await createOrganization(db, { slug: "logs", name: "Logs", ownerId: "one" }, operator);
      await Promise.all(Array.from({ length: 30 }, (_, i) => db.withTenant(org, (tx) => recordEvent(tx, org.orgId, { actor: { type: "user", id: "one" }, action: "test.event", resource: { type: "n", id: `"${i}',ü` } }))));
      expect((await entries(org)).map((e) => Number(e.seq))).toEqual(Array.from({ length: 31 }, (_, i) => i + 1));
      expect(await firstError(org)).toBeNull();
      // The hash doesn't depend on the time zone of whoever checks it.
      const elsewhere = await db.withTenant(org, async (tx) => {
        await tx.query("SET LOCAL TIME ZONE 'Asia/Tokyo'");
        return tx.query("SELECT katodoc.audit_first_error() AS seq");
      });
      expect(elsewhere).toEqual([{ seq: null }]);
      for (const sql of ["UPDATE katodoc.audit_logs SET action = 'a.b'", "DELETE FROM katodoc.audit_logs", "TRUNCATE katodoc.audit_logs",
        `INSERT INTO katodoc.audit_logs (org_id, actor_type, actor_id, action, outcome, at) VALUES ('${org.orgId}', 'user', 'x', 'a.b', 'ok', now())`]) {
        await expect(db.withTenant(org, (tx) => tx.query(sql)), sql).rejects.toMatchObject({ code: "42501" });
      }
      // Not even the administrator, as long as the trigger is there.
      await expect(admin("DELETE FROM katodoc.audit_logs")).rejects.toMatchObject({ code: "KD002" });

      const off = "SET session_replication_role = replica;";
      const where = (n: number) => `WHERE org_id = '${org.orgId}' AND seq = ${n}`;
      await admin(`${off} UPDATE katodoc.audit_logs SET actor_id = 'someone else' ${where(12)}`);
      expect(await firstError(org)).toBe("12");
      await admin(`${off} UPDATE katodoc.audit_logs SET actor_id = 'one' ${where(12)}`);
      expect(await firstError(org)).toBeNull();
      await admin(`${off} DELETE FROM katodoc.audit_logs ${where(20)}`);
      expect(await firstError(org)).toBe("21");
    });

    it("undoes the change if its entry can't be written", async () => {
      await expect(db.withTenant(a, async (tx) => {
        await tx.query("UPDATE katodoc.organizations SET name = 'Changed'");
        await recordEvent(tx, a.orgId, { actor: operator, action: "not an action" });
      })).rejects.toMatchObject({ code: "23514" });
      expect((await db.find.organizations("anna"))[0]!.name).toBe("Acme");
    });
  });

  it("lets only the deletion role delete an organisation, one at a time, its log first", async () => {
    const org = await createOrganization(db, { slug: "leaving", name: "Leaving", ownerId: "one" }, operator);
    await fill(org);
    await expect(db.withTenant(org, (tx) => tx.query("DELETE FROM katodoc.organizations"))).rejects.toMatchObject({ code: "42501" });
    await expect(db.withTenant(org, (tx) => tx.query("DELETE FROM katodoc.org_keys"))).rejects.toMatchObject({ code: "42501" });
    const purge = (sql: string) => admin(`BEGIN; SET LOCAL ROLE katodoc_purge; SELECT set_config('app.org_id', '${org.orgId}', true); ${sql}; COMMIT`);
    await expect(purge("DELETE FROM katodoc.organizations")).rejects.toMatchObject({ code: "23503" });
    await purge("DELETE FROM katodoc.audit_logs; DELETE FROM katodoc.organizations");
    await gone(org.orgId);
  });
  /** Nothing in any table, and everything of another organisation still there. */
  const gone = async (orgId: string) => {
    for (const t of await tables()) {
      if (t !== "deletion_receipts") expect(await admin(`SELECT 1 FROM katodoc.${t} WHERE ${orgColumn(t)} = $1`, [orgId]), t).toEqual([]);
      expect((await admin(`SELECT 1 FROM katodoc.${t} WHERE ${orgColumn(t)} = $1`, [b.orgId])).length, t).toBeGreaterThan(0);
    }
  };

  describe("the end of an organisation", () => {
    const leaving = async (slug: string) => {
      const org = await createOrganization(db, { slug, name: "Leaving", ownerId: "one" }, operator);
      await fill(org);
      const as = (sql: string, values: unknown[] = []) => db.withTenant(org, (tx) => tx.query(sql, values));
      const earlier = (days: number) => admin(`SET session_replication_role = replica; UPDATE katodoc.organizations SET deleting_since = now() - interval '${days} days' WHERE id = '${org.orgId}'`);
      return { org, as, earlier };
    };
    const DELETING = "UPDATE katodoc.organizations SET status = 'deleting'";

    it("comes no sooner than seven days after it was asked for, by the database's clock", async () => {
      const { org, as, earlier } = await leaving("seven-days");
      const purge = () => as("SELECT * FROM katodoc.purge_organization()");
      const early = { code: "KD004" };
      await expect(purge()).rejects.toMatchObject(early);
      await as(DELETING);
      await expect(purge()).rejects.toMatchObject(early);
      await expect(as("UPDATE katodoc.organizations SET deleting_since = now() - interval '9 days'")).rejects.toMatchObject({ code: "42501" });
      await earlier(6);
      await expect(purge()).rejects.toMatchObject(early);
      await as("UPDATE katodoc.organizations SET status = 'active'"); // kept after all
      await as(DELETING);
      await expect(purge()).rejects.toMatchObject(early); // the days start again
      await earlier(8);
      await expect(as("UPDATE katodoc.organizations SET status = 'active'")).rejects.toMatchObject({ code: "KD003" });

      const [{ entries }] = await admin("SELECT count(*)::int AS entries FROM katodoc.audit_logs WHERE org_id = $1", [org.orgId]) as [{ entries: number }];
      expect(await purge()).toEqual([expect.objectContaining({ org_id: org.orgId, workspaces: "1", documents: "1", bytes: "5", members: "3", log_entries: String(entries) })]);
      await gone(org.orgId);
      expect(await as("SELECT documents FROM katodoc.deletion_receipts")).toEqual([{ documents: "1" }]);
      expect(await db.withTenant(a, (tx) => tx.query("SELECT 1 FROM katodoc.deletion_receipts WHERE org_id = $1", [org.orgId]))).toEqual([]);
      await expect(purge()).rejects.toMatchObject(early);
    });

    it("takes the accounts of those who are in no other organisation, and only theirs", async () => {
      const { org, as, earlier } = await leaving("accounts");
      await admin(`INSERT INTO katodoc_auth."user" ("id", "name", "email", "emailVerified") VALUES ('only-here', 'o', 'only@example.com', true)`);
      await as("INSERT INTO katodoc.memberships (org_id, user_id, role) VALUES ($1, 'only-here', 'viewer')", [org.orgId]);
      await as(DELETING);
      await earlier(8);
      expect(await as("SELECT accounts, members FROM katodoc.purge_organization()")).toEqual([{ accounts: "1", members: "4" }]);
      expect(await admin(`SELECT "id" FROM katodoc_auth."user" WHERE "id" IN ('only-here', 'one', 'mia', 'vic') ORDER BY 1`)).toEqual(["mia", "one", "vic"].map((id) => ({ id })));
    });

    it("shows it only to its owners while they can still stop it", async () => {
      const { org, as } = await leaving("still-there");
      expect(await db.find.leaving("one")).toEqual([]);
      await as(DELETING);
      expect((await db.find.organizations("one")).some((o) => o.orgId === org.orgId)).toBe(false);
      expect(await db.find.workspace("one", "still-there", "main")).toBeUndefined();
      const [found] = await db.find.leaving("one");
      expect(found).toMatchObject({ orgId: org.orgId, slug: "still-there", name: "Leaving" });
      expect((found!.deletesAt.getTime() - Date.now()) / 86_400_000).toBeCloseTo(7, 2);
      for (const other of ["mia", "vic", "anna", ""]) expect(await db.find.leaving(other)).toEqual([]);
      expect((await db.find.everyOrganization()).find((o) => o.orgId === org.orgId)).toMatchObject({ status: "deleting", workspaceIds: [org.workspaceId] });
    });
  });

  it("lets the app shorten the security log only by the owner's time, at least 90 days, and keeps the chain checkable", async () => {
    const org = await createOrganization(db, { slug: "old-log", name: "Old", ownerId: "one" }, operator);
    const as = <R = Record<string, unknown>>(sql: string) => db.withTenant(org, (tx) => tx.query<R>(sql));
    for (let i = 0; i < 5; i++) await db.withTenant(org, (tx) => recordEvent(tx, org.orgId, { actor: operator, action: "test.event" }));
    const purge = async () => (await as<{ n: string }>("SELECT katodoc.purge_log() AS n"))[0]!.n;
    await admin(`SET session_replication_role = replica; UPDATE katodoc.audit_logs SET at = at - interval '100 days' WHERE org_id = '${org.orgId}' AND seq <= 3`);
    expect(await purge()).toBe("0"); // nobody has chosen a time
    await expect(as("UPDATE katodoc.organizations SET keep_security_days = 89")).rejects.toMatchObject({ code: "23514" });
    await as("UPDATE katodoc.organizations SET keep_security_days = 90");
    const others = await admin("SELECT count(*) FROM katodoc.audit_logs WHERE org_id <> $1", [org.orgId]);
    expect(await purge()).toBe("3");
    expect(await as("SELECT seq FROM katodoc.audit_logs ORDER BY seq")).toEqual(["4", "5", "6"].map((seq) => ({ seq })));
    expect(await as("SELECT katodoc.audit_first_error() AS seq")).toEqual([{ seq: null }]);
    expect(await admin("SELECT count(*) FROM katodoc.audit_logs WHERE org_id <> $1", [org.orgId])).toEqual(others);
    // The newest stays, however old it is: the numbers have to go on from it.
    await admin(`SET session_replication_role = replica; UPDATE katodoc.audit_logs SET at = at - interval '100 days' WHERE org_id = '${org.orgId}'`);
    expect(await purge()).toBe("2");
    await db.withTenant(org, (tx) => recordEvent(tx, org.orgId, { actor: operator, action: "test.event" }));
    expect(await as("SELECT seq FROM katodoc.audit_logs ORDER BY seq")).toEqual(["6", "7"].map((seq) => ({ seq })));
  });

  it("refuses to run with a login that could see everything", async () => {
    await admin("CREATE ROLE loose LOGIN IN ROLE katodoc_app, katodoc_owner; CREATE ROLE stranger LOGIN; CREATE ROLE past LOGIN BYPASSRLS IN ROLE katodoc_app; CREATE ROLE cleaner LOGIN IN ROLE katodoc_app, katodoc_purge");
    const ready = async (user: string, database = "kd") => {
      const d = openDatabase(pgServer.url(user, database));
      try { return await d.ready(); } finally { await d.close(); }
    };
    await ready("server");
    for (const user of ["root_admin", "host_admin", "past"]) await expect(ready(user), user).rejects.toThrow(/get past the separation/);
    for (const user of ["loose", "cleaner"]) await expect(ready(user), user).rejects.toThrow(/also has rights/);
    await expect(ready("stranger")).rejects.toThrow(/not in katodoc_app/);
    await expect(ready("server", "postgres")).rejects.toThrow(/npm run migrate/);
    // A database from before there were accounts.
    await pgServer.admin("postgres", "CREATE DATABASE older OWNER host_admin");
    await pgServer.admin("older", "CREATE SCHEMA katodoc; GRANT USAGE ON SCHEMA katodoc TO katodoc_app; CREATE TABLE katodoc.organizations (id int)");
    await expect(ready("server", "older")).rejects.toThrow(/earlier version.*npm run migrate/);
  });

  describe("migrations", () => {
    const fresh = async (name: string) => {
      await pgServer.admin("postgres", `CREATE DATABASE ${name} OWNER host_admin`);
      return pgServer.url("host_admin", name);
    };
    const all = ["0001_roles.sql", "0002_tenancy.sql", "0003_keys.sql", "0004_documents.sql", "0005_audit.sql", "0006_identity.sql", "0007_redaction.sql", "0008_lifecycle.sql"];

    it("shows first, applies once, also when two start together", async () => {
      const url = await fresh("twice");
      expect(await migrate(url, MIGRATIONS, { apply: false })).toEqual({ applied: [], pending: all });
      expect(await migrate(url, MIGRATIONS, { apply: false })).toEqual({ applied: [], pending: all }); // looking changed nothing
      const both = await Promise.all([1, 2].map(() => migrate(url, MIGRATIONS, { apply: true })));
      expect(both.map((m) => m.pending.length).sort()).toEqual([0, all.length]);
    });

    it("undoes a file that fails, and refuses one that was changed or is unknown", async () => {
      const url = await fresh("broken");
      const dir = await mkdtemp(join(tmpdir(), "migrations-"));
      try {
        await cp(MIGRATIONS, dir, { recursive: true });
        const next = join(dir, "0009_more.sql");
        await writeFile(next, "CREATE TABLE katodoc.extra (id int); SELECT 1/0;");
        await expect(migrate(url, dir, { apply: true })).rejects.toThrow(/0009_more.sql failed and was undone/);
        expect(await pgServer.admin("broken", "SELECT to_regclass('katodoc.extra') AS t")).toEqual([{ t: null }]);
        await writeFile(next, "CREATE TABLE katodoc.extra (id int);");
        expect(await migrate(url, dir, { apply: true })).toEqual({ applied: all, pending: ["0009_more.sql"] });
        await expect(migrate(url, MIGRATIONS, { apply: true })).rejects.toThrow(/this version of KatoDoc doesn't/);
        await writeFile(join(dir, "0003_keys.sql"), `${await readFile(join(dir, "0003_keys.sql"), "utf8")}\n-- later`);
        await expect(migrate(url, dir, { apply: true })).rejects.toThrow(/0003_keys.sql was changed/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
