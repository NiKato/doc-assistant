/**
 * Reading the security log, and checking that nobody has changed it. Each entry holds the hash of the one before it,
 * so a change in the middle shows by itself. Against somebody who recomputes every later hash, or cuts entries off at
 * the end, the newest hash is written down outside the database once a day: one small file for each organisation,
 * with numbers and hashes, nothing readable.
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Database, Tx } from "../db/database";
import { appendPrivate } from "../privateFiles";
import { orgDir } from "./layout";
import { asManager, type Manager } from "./members";

export interface LogEntry {
  number: number;
  at: Date;
  action: string;
  outcome: "ok" | "refused" | "failed";
  actor: { type: string; id: string; name: string | null };
  /** `workspace`: the name of the one a person was let into, or taken off the list of. */
  resource: { type: string; id: string | null; name: string | null; workspace?: string | null } | null;
  ip: string | null;
  userAgent: string | null;
}

const ENTRIES = `SELECT a.seq::int AS number, a.at, a.action, a.outcome,
    jsonb_build_object('type', a.actor_type, 'id', a.actor_id, 'name', coalesce(u.name, k.label)) AS actor,
    CASE WHEN a.resource_type IS NOT NULL THEN jsonb_build_object('type', a.resource_type, 'id', a.resource_id, 'name', coalesce(ru.name, d.source, w.name))
      || CASE WHEN a.resource_type = 'workspace_person' THEN jsonb_build_object('name', ru.name, 'workspace', w.name) ELSE '{}' END END AS resource,
    host(a.ip) AS ip, a.user_agent AS "userAgent"
  FROM katodoc.audit_logs a
  LEFT JOIN katodoc_auth."user" u ON a.actor_type = 'user' AND u.id = a.actor_id
  LEFT JOIN katodoc.api_keys k ON a.actor_type = 'api_key' AND k.org_id = a.org_id AND k.id::text = a.actor_id
  LEFT JOIN katodoc_auth."user" ru ON ru.id = CASE a.resource_type WHEN 'user' THEN a.resource_id WHEN 'workspace_person' THEN substr(a.resource_id, 38) END
  LEFT JOIN katodoc.documents d ON a.resource_type = 'document' AND d.org_id = a.org_id AND d.id::text = a.resource_id
  LEFT JOIN katodoc.workspaces w ON a.resource_type IN ('workspace', 'workspace_person') AND w.org_id = a.org_id AND w.id::text = left(a.resource_id, 36)
  WHERE a.org_id = $1 AND a.seq < $2`;

/** Newest first. `before`: the number of the last entry seen, for the next page. */
export const entriesBefore = (tx: Tx, orgId: string, before: number, limit: number): Promise<LogEntry[]> => tx.query<LogEntry>(`${ENTRIES} ORDER BY a.seq DESC LIMIT $3`, [orgId, before, limit]);

export const readLog = (db: Database, by: Manager, page: { before?: number; limit?: number }): Promise<LogEntry[]> =>
  asManager(db, by, "log.read", (tx) => entriesBefore(tx, by.orgId, page.before ?? Number.MAX_SAFE_INTEGER, page.limit ?? 100));

/** One day's note: the oldest and newest entry there were, and the newest one's hash. */
interface Note {
  at: string;
  oldest: number;
  newest: number;
  hash: string;
}

/** Beside the organisations' folders. No organisation's id starts with a dot. */
const notesFile = (root: string, orgId: string) => join(orgDir(join(root, ".log-hashes"), orgId), "hashes.jsonl");

async function notesOf(root: string, orgId: string): Promise<Note[]> {
  const text = await readFile(notesFile(root, orgId), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Note);
}

const ends = async (tx: Tx, orgId: string) => {
  const [row] = await tx.query<{ oldest: number; newest: number; hash: string }>(
    `SELECT (SELECT min(seq)::int FROM katodoc.audit_logs WHERE org_id = $1) AS oldest, seq::int AS newest, encode(hash, 'hex') AS hash FROM katodoc.audit_logs WHERE org_id = $1 ORDER BY seq DESC LIMIT 1`, [orgId]);
  return row;
};

/** Undefined if nothing has changed since the last note. The line also goes to the server's log, which is often kept elsewhere. */
export async function noteNewestHash(db: Database, root: string, orgId: string): Promise<Note | undefined> {
  const now = await db.withTenant({ orgId }, (tx) => ends(tx, orgId));
  if (!now) return undefined;
  const last = (await notesOf(root, orgId)).at(-1);
  if (last && last.newest === now.newest && last.oldest === now.oldest) return undefined;
  const note = { at: new Date().toISOString(), ...now };
  await mkdir(join(root, ".log-hashes"), { recursive: true, mode: 0o700 });
  await appendPrivate(notesFile(root, orgId), `${JSON.stringify(note)}\n`);
  return note;
}

export const forgetHashes = (root: string, orgId: string) => rm(orgDir(join(root, ".log-hashes"), orgId), { recursive: true, force: true });

export interface LogCheck {
  intact: boolean;
  /** What is wrong, in words. Null: nothing. */
  problem: string | null;
  entries: number;
  /** For whoever wants to keep it themselves: the same number must have the same hash next year. */
  newest: { number: number; hash: string } | null;
  /** The last day a hash was written down outside the database. Entries after it are only protected by their chain. */
  comparedUpTo: string | null;
}

export const checkLog = (db: Database, by: Manager, root: string): Promise<LogCheck> =>
  asManager(db, by, "log.read", async (tx) => {
    const notes = await notesOf(root, by.orgId);
    const now = await ends(tx, by.orgId);
    const [chain] = await tx.query<{ seq: string | null }>("SELECT katodoc.audit_first_error() AS seq");
    const [{ n } = { n: 0 }] = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM katodoc.audit_logs WHERE org_id = $1", [by.orgId]);
    const last = notes.at(-1);
    const answer = (problem: string | null): LogCheck => ({ intact: problem === null, problem, entries: n, newest: now ? { number: now.newest, hash: now.hash } : null, comparedUpTo: last?.at ?? null });

    if (chain!.seq !== null) return answer(`Entry ${chain!.seq} was changed, or the one before it is missing.`);
    if (last && (!now || now.newest < last.newest)) return answer(`Entries up to ${last.newest} were there on ${last.at.slice(0, 10)}. The newest one now is ${now?.newest ?? "none"}.`);
    // Old entries go at the end of their time, and that is noted the same day.
    if (last && now && now.oldest > last.oldest) return answer(`The entries from ${last.oldest} to ${now.oldest - 1} are missing.`);
    const there = await tx.query<{ seq: number; hash: string }>("SELECT seq::int, encode(hash, 'hex') AS hash FROM katodoc.audit_logs WHERE org_id = $1 AND seq = ANY($2)", [by.orgId, notes.map((x) => x.newest)]);
    const other = notes.find((x) => there.some((t) => t.seq === x.newest && t.hash !== x.hash));
    return answer(other ? `Entry ${other.newest} or one before it isn't the one that was there on ${other.at.slice(0, 10)}.` : null);
  });
