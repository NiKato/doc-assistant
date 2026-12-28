/**
 * The database for several organisations. There are two ways in: `withTenant`, which sees one organisation and
 * nothing else, and `find`, for what has to be looked up before the organisation is known. Row security in the
 * database does the separating (db/migrations/), so a query that forgets its filter finds nothing of anybody else's.
 * It protects against mistakes in this program, not against somebody who has taken it over: that person could name
 * any organisation.
 */
import pg, { type Client, type PoolClient } from "pg";
import { AppError } from "../errors";
import type { WorkspaceRef } from "../tenancy/context";
import type { Role } from "../tenancy/permissions";
import { checkedUrl } from "./connection";

export interface Tx {
  /** One statement; values only as $1, $2, … Returns the rows. */
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<R[]>;
}

export interface FoundKey extends WorkspaceRef {
  keyId: string;
  role: Role;
  label: string;
}
export interface FoundInvite {
  inviteId: string;
  orgId: string;
  orgName: string;
  email: string;
  role: Role;
}

export interface EveryOrganization {
  orgId: string;
  slug: string;
  status: "active" | "deleting";
  workspaceIds: string[];
}

export interface Database {
  /** Fails if this login could see past the row security, or if the tables aren't there. Call it before anything else. */
  ready(): Promise<void>;
  /** All of `work` happens, or none of it. `tx` ends with it. */
  withTenant<T>(ref: { orgId: string }, work: (tx: Tx) => Promise<T>): Promise<T>;
  find: {
    /** Undefined also if the person isn't a member: nobody learns that it exists. */
    workspace(userId: string, orgSlug: string, workspaceSlug: string): Promise<(WorkspaceRef & { role: Role }) | undefined>;
    organizations(userId: string): Promise<{ orgId: string; slug: string; name: string; role: Role }[]>;
    apiKey(sha256: Buffer): Promise<FoundKey | undefined>;
    invite(sha256: Buffer): Promise<FoundInvite | undefined>;
    /** An organisation that nobody has joined yet, for the operator to invite its first owner again. */
    unclaimed(orgSlug: string): Promise<{ orgId: string; name: string } | undefined>;
    /** Every organisation, also one about to be deleted: for the server's daily work and the operator, never for a request. */
    everyOrganization(): Promise<EveryOrganization[]>;
    /** Those about to be deleted that this person owns. Nobody else finds them any more. */
    leaving(userId: string): Promise<{ orgId: string; slug: string; name: string; deletesAt: Date }[]>;
  };
  /**
   * Makes this the only server on the database, until close(). Two would write over each other's files and each count
   * sign-in attempts for itself. `onLost`: the connection broke and another server was faster.
   */
  claim(onLost: () => void): Promise<void>;
  close(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function openDatabase(url: string, opts: { max?: number; log?: (line: Record<string, unknown>) => void } = {}): Database {
  const pool = new pg.Pool({
    connectionString: checkedUrl(url, "DATABASE_URL"),
    max: opts.max ?? 10,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
    application_name: "katodoc",
  });
  // An unused connection that breaks (the database restarts) is replaced at the next query. Unheard, it would end the process.
  pool.on("error", (err) => (opts.log ?? ((l) => console.error(JSON.stringify(l))))({ level: "warn", msg: "database connection lost", error: err.message }));

  const run = async <R>(on: Pick<PoolClient, "query">, text: string, values: unknown[] = []) => (await on.query<R>({ text, values, queryMode: "extended" })).rows;

  // The lock belongs to this one connection and ends with it, however the process ends.
  let holder: Client | undefined;
  let closing = false;
  const claim = async (onLost: () => void) => {
    const client = new pg.Client({
      connectionString: checkedUrl(url, "DATABASE_URL"),
      connectionTimeoutMillis: 5000,
      application_name: "katodoc server",
      // So that the lock of a computer that went off is free again after a minute, not hours.
      options: "-c tcp_keepalives_idle=30 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=3 -c idle_session_timeout=0",
    });
    let lost = false;
    client.on("error", () => {
      if (lost || closing) return;
      lost = true;
      if (holder === client) void again(onLost);
    });
    await client.connect();
    const { rows } = await client.query<{ mine: boolean }>("SELECT pg_try_advisory_lock(hashtextextended('katodoc server', 0)) AS mine");
    if (!rows[0]!.mine) {
      await client.end();
      throw new AppError("CONFLICT", "Another KatoDoc server is using this database. Stop it first; only one may run. If it just ended, try again in a minute.");
    }
    holder = client;
  };
  const again = async (onLost: () => void) => {
    while (!closing) {
      try {
        return await claim(onLost);
      } catch (err) {
        if (err instanceof AppError) return onLost();
        await new Promise((r) => setTimeout(r, 1000)); // the database isn't back yet
      }
    }
  };

  return {
    claim,

    async ready() {
      const [me] = await run<{ name: string; unbound: boolean }>(
        pool,
        `SELECT current_user AS name, rolsuper OR rolbypassrls OR rolcreaterole AS unbound
         FROM pg_roles WHERE rolname = current_user`,
      );
      const wrong = (why: string) =>
        new AppError("CONFIG", `The server must not use the database as "${me!.name}": ${why}. Make a login that is only in katodoc_app (docs/DEPLOYMENT.md, "Database").`);
      if (me!.unbound) throw wrong("this login can get past the separation between organisations");
      const [roles] = await run<{ app: boolean; more: boolean }>(
        pool,
        `SELECT bool_or(rolname = 'katodoc_app' AND pg_has_role(oid, 'USAGE')) AS app, bool_or(rolname <> 'katodoc_app' AND pg_has_role(oid, 'MEMBER')) AS more
         FROM pg_roles WHERE rolname IN ('katodoc_app', 'katodoc_owner', 'katodoc_purge', 'katodoc_lookup')`,
      );
      const empty = () => new AppError("CONFIG", "The database has no KatoDoc tables yet. Run: npm run migrate");
      if (roles!.app === null) throw empty();
      if (roles!.more) throw wrong("this login also has rights meant for migrations, lookups or deletion");
      if (!roles!.app) throw wrong("this login is not in katodoc_app");
      // Only now: without rights on the schema, this question itself is an error.
      const [tables] = await run<{ there: boolean }>(pool, "SELECT to_regclass('katodoc.organizations') IS NOT NULL AS there");
      if (!tables!.there) throw empty();
      const [newest] = await run<{ there: boolean }>(pool, "SELECT to_regclass('katodoc.deletion_receipts') IS NOT NULL AS there");
      if (!newest!.there) throw new AppError("CONFIG", "The database is from an earlier version of KatoDoc. Run: npm run migrate");
    },

    async withTenant({ orgId }, work) {
      if (!UUID.test(orgId)) throw new AppError("INPUT", "Not an organisation id.");
      const client = await pool.connect();
      let open = true;
      let broken: Error | undefined;
      const tx: Tx = {
        async query<R>(text: string, values?: unknown[]) {
          // Used after its end, it would run in whichever organisation has the connection by then.
          if (!open) throw new Error("This database transaction has ended.");
          return run<R>(client, text, values);
        },
      };
      try {
        await client.query("BEGIN");
        await run(client, "SELECT set_config('app.org_id', $1, true)", [orgId]); // true: ends with the transaction
        const result = await work(tx);
        open = false;
        // COMMIT after a failed statement is a rollback that reports no error.
        const [state] = await run<{ org: string | null }>(client, "SELECT current_setting('app.org_id', true) AS org");
        if (state?.org !== orgId) throw new Error("The transaction was ended or its organisation changed inside withTenant.");
        await client.query("COMMIT");
        return result;
      } catch (err) {
        open = false;
        await client.query("ROLLBACK").catch((e: Error) => (broken = e));
        throw err;
      } finally {
        client.release(broken);
      }
    },

    find: {
      async workspace(userId, orgSlug, workspaceSlug) {
        const [r] = await run<WorkspaceRef & { role: Role }>(pool, `SELECT org_id AS "orgId", workspace_id AS "workspaceId", role FROM katodoc.find_workspace($1, $2, $3)`, [userId, orgSlug, workspaceSlug]);
        return r;
      },
      organizations: (userId) => run(pool, `SELECT org_id AS "orgId", slug, name, role FROM katodoc.find_organizations($1)`, [userId]),
      async apiKey(sha256) {
        const [r] = await run<FoundKey>(pool, `SELECT key_id AS "keyId", org_id AS "orgId", workspace_id AS "workspaceId", role, label FROM katodoc.find_api_key($1)`, [sha256]);
        return r;
      },
      async invite(sha256) {
        const [r] = await run<FoundInvite>(pool, `SELECT invite_id AS "inviteId", org_id AS "orgId", org_name AS "orgName", email, role FROM katodoc.find_invite($1)`, [sha256]);
        return r;
      },
      async unclaimed(orgSlug) {
        const [r] = await run<{ orgId: string; name: string }>(pool, `SELECT org_id AS "orgId", name FROM katodoc.find_unclaimed($1)`, [orgSlug]);
        return r;
      },
      everyOrganization: () => run(pool, `SELECT org_id AS "orgId", slug, status, array_remove(array_agg(workspace_id::text ORDER BY workspace_id), NULL) AS "workspaceIds" FROM katodoc.find_every_workspace() GROUP BY org_id, slug, status ORDER BY org_id`),
      leaving: (userId) => run(pool, `SELECT org_id AS "orgId", slug, name, deletes_at AS "deletesAt" FROM katodoc.find_leaving($1)`, [userId]),
    },

    async close() {
      closing = true;
      await Promise.all([pool.end(), holder?.end()]);
    },
  };
}
