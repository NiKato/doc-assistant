/**
 * Everything of one organisation in one zip file, for its owners: to look at, to move elsewhere, or to keep before
 * deleting it. Made in the background, one at a time. It is kept for a day, in the organisation's own folder,
 * encrypted like the rest and in parts, so that neither making nor sending it needs the memory for all of it.
 */
import { randomUUID } from "node:crypto";
import type { KeyProvider } from "../crypto/keyProvider";
import type { Database, Tx } from "../db/database";
import { AppError } from "../errors";
import { extractionResultsToCsv, csvTable } from "../extraction/export";
import { ARCHIVE_DIR, ARCHIVE_MANIFEST } from "../library/library";
import type { Reader } from "../library/book";
import { AUDIT_FILE } from "../observability/audit";
import { registerToCsv } from "../register/register";
import type { KnowledgeService } from "../service";
import { EncryptedFolder } from "../storage/encryptedFolder";
import type { Folder } from "../storage/folder";
import { zip, type ZipEntry } from "../storage/zip";
import type { WorkspaceRef } from "./context";
import { orgDir, orgExportsDir } from "./layout";
import { retentionOf } from "./lifecycle";
import { entriesBefore, type LogEntry } from "./logReview";
import { asManager, type Manager } from "./members";
import { orgDataKeys } from "./orgKeys";
import { recordEvent } from "./securityLog";

export const EXPORT_HOURS = 24;

export interface ExportState {
  id: string;
  status: "waiting" | "running" | "ready" | "failed" | "expired";
  askedAt: Date;
  bytes: number | null;
  expiresAt: Date | null;
}

export interface ExportsDeps {
  db: Database;
  /** Where the organisations' folders are. */
  root: string;
  master: KeyProvider;
  workspaces: { use<R>(ref: WorkspaceRef, work: (open: { service: KnowledgeService }) => R | Promise<R>): Promise<R> };
  log: (line: Record<string, unknown>) => void;
  /** Size of the encrypted parts. Default 8 MB. */
  partBytes?: number;
}

const STATE = `id, status, asked_at AS "askedAt", bytes::float8, expires_at AS "expiresAt"`;
const partName = (id: string, n: number) => `${id}/${n}`;

export type Exports = ReturnType<typeof openExports>;

export function openExports({ db, root, master, workspaces, log, partBytes = 8 * 1024 * 1024 }: ExportsDeps) {
  let working: Promise<unknown> = Promise.resolve();
  /** The exports this server is making or about to make, with their organisation. */
  const underWay = new Map<string, string>();
  /**
   * Every export this server has begun, finished or not. An unfinished one that isn't here was given up when the server
   * stopped. Not decided by `underWay`: one that ends while removeExpired is looking would seem given up, and lose its file.
   */
  const ours = new Set<string>();

  const folderOf = (orgId: string): Folder =>
    new EncryptedFolder(orgExportsDir(root, orgId), "export", { orgId, workspaceId: "exports" }, () => orgDataKeys(db, orgId, orgDir(root, orgId), master));
  const removeParts = async (orgId: string, wanted: (id: string) => boolean) => {
    const folder = folderOf(orgId);
    for (const name of await folder.list({ deep: true })) if (wanted(name.split("/")[0]!)) await folder.remove(name);
  };

  async function make(by: Manager, id: string): Promise<void> {
    const { orgId } = by;
    const set = (sql: string, values: unknown[] = []) => db.withTenant(by, (tx) => tx.query(`UPDATE katodoc.exports SET ${sql} WHERE org_id = $1 AND id = $2`, [orgId, id, ...values]));
    try {
      await set("status = 'running'");
      const folder = folderOf(orgId);
      let [parts, bytes, held, size] = [0, 0, [] as Buffer[], 0];
      const save = async () => {
        await folder.write(partName(id, parts++), Buffer.concat(held));
        [held, size] = [[], 0];
      };
      for await (const chunk of zip(contents(by))) {
        bytes += chunk.length;
        for (let at = 0; at < chunk.length; ) {
          const piece = chunk.subarray(at, at + partBytes - size);
          held.push(piece);
          size += piece.length;
          at += piece.length;
          if (size === partBytes) await save();
        }
      }
      if (size) await save();
      await set(`status = 'ready', bytes = $3, parts = $4, finished_at = now(), expires_at = now() + interval '${EXPORT_HOURS} hours'`, [bytes, parts]);
      log({ level: "info", msg: "export ready", organization: orgId, bytes });
    } catch (err) {
      log({ level: "error", msg: "export failed", organization: orgId, error: String(err) });
      await removeParts(orgId, (x) => x === id).catch(() => undefined);
      await set("status = 'failed', finished_at = now()").catch(() => ours.delete(id)); // then removeExpired does it
    }
  }

  /** The workspace stays open until the last of its entries has been taken. */
  async function* within(ref: WorkspaceRef, entries: (service: KnowledgeService) => AsyncGenerator<ZipEntry>): AsyncGenerator<ZipEntry> {
    let close!: () => void;
    const closed = new Promise<void>((r) => (close = r));
    const service = await new Promise<KnowledgeService>((resolve, reject) => {
      workspaces.use(ref, (open) => (resolve(open.service), closed)).catch(reject);
    });
    try {
      yield* entries(service);
    } finally {
      close();
    }
  }

  async function* contents(by: Manager): AsyncGenerator<ZipEntry> {
    const { orgId } = by;
    const about = await db.withTenant(by, async (tx) => ({
      organization: (await tx.query("SELECT id, name, slug AS address, created_at AS created FROM katodoc.organizations WHERE id = $1", [orgId]))[0]!,
      daysKept: await retentionOf(tx, orgId),
      workspaces: await tx.query<{ id: string; address: string; name: string }>("SELECT id, slug AS address, name, access, redact_personal AS \"personalDataRemoved\" FROM katodoc.workspaces WHERE org_id = $1 ORDER BY slug", [orgId]),
    }));
    yield { name: "README.txt", content: readme(String(about.organization["name"])) };
    yield json("organization.json", { ...about, exportedAt: new Date() });

    const people = await db.withTenant(by, async (tx) => ({
      members: await tx.query(`SELECT u.id, u.name, u.email, m.role, m.created_at AS since FROM katodoc.memberships m JOIN katodoc_auth."user" u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY u.name, u.id`, [orgId]),
      "workspace-members": await tx.query("SELECT w.slug AS workspace, x.user_id AS id FROM katodoc.workspace_members x JOIN katodoc.workspaces w ON w.id = x.workspace_id WHERE x.org_id = $1 ORDER BY 1, 2", [orgId]),
      invites: await tx.query("SELECT email, role, invited_by, created_at AS created, expires_at AS expires, accepted_at AS accepted, revoked_at AS withdrawn FROM katodoc.invites WHERE org_id = $1 ORDER BY created_at", [orgId]),
      // Never the key itself, which isn't stored.
      "access-keys": await tx.query(
        "SELECT k.id, k.label, k.role, w.slug AS workspace, k.created_by, k.created_at AS created, k.expires_at AS expires, k.last_used_at AS last_used, k.revoked_at AS revoked FROM katodoc.api_keys k JOIN katodoc.workspaces w ON w.id = k.workspace_id WHERE k.org_id = $1 ORDER BY k.created_at", [orgId]),
    }));
    for (const [name, rows] of Object.entries(people)) yield* table(name, rows);
    yield* table("security-log", (await wholeLog(by)).map(({ actor, resource, ...e }) => ({
      ...e, actor_type: actor.type, actor_id: actor.id, actor: actor.name, resource_type: resource?.type ?? null, resource_id: resource?.id ?? null, resource: resource?.name ?? null,
    })));

    const who: Reader = { userId: by.userId, role: "owner" };
    for (const w of about.workspaces) yield* within({ orgId, workspaceId: w.id }, (service) => workspaceContents(service, `workspaces/${w.address}`, who));
  }

  async function wholeLog(by: Manager): Promise<LogEntry[]> {
    const all: LogEntry[] = [];
    for (let before = Number.MAX_SAFE_INTEGER; ; ) {
      const page = await db.withTenant(by, (tx) => entriesBefore(tx, by.orgId, before, 1000));
      all.push(...page);
      if (page.length < 1000) return all.reverse();
      before = page.at(-1)!.number;
    }
  }

  return {
    /** Starts one. It goes on after the request; ask for `latest` to see when it is ready. */
    async start(by: Manager): Promise<ExportState> {
      const id = randomUUID();
      underWay.set(id, by.orgId);
      ours.add(id); // before it is in the database, where removeExpired looks
      try {
        const state = await asManager(db, by, "organization.export", async (tx) => {
          const [made] = await tx.query<ExportState>(`INSERT INTO katodoc.exports (id, org_id, asked_by) VALUES ($3, $1, $2) ON CONFLICT (org_id) WHERE status IN ('waiting', 'running') DO NOTHING RETURNING ${STATE}`, [by.orgId, by.userId, id]);
          if (!made) throw new AppError("CONFLICT", "An export is being made already.");
          await recordEvent(tx, by.orgId, { actor: by.actor, action: "export.start", resource: { type: "export", id } });
          return made;
        });
        working = working.then(() => make(by, id)).finally(() => underWay.delete(id));
        return state;
      } catch (err) {
        underWay.delete(id);
        throw err;
      }
    },

    latest: (by: Manager): Promise<ExportState | null> =>
      asManager(db, by, "organization.export", async (tx) => (await tx.query<ExportState>(`SELECT ${STATE} FROM katodoc.exports WHERE org_id = $1 ORDER BY asked_at DESC, id LIMIT 1`, [by.orgId]))[0] ?? null),

    /** For whoever is an owner at this moment. Noted before the first byte is sent. */
    async open(by: Manager, id: string): Promise<{ filename: string; bytes: number; chunks: AsyncGenerator<Buffer> }> {
      const { bytes, parts, day, slug } = await asManager(db, by, "organization.export", async (tx) => {
        const [row] = await tx.query<{ bytes: number; parts: number; day: string; slug: string }>(
          `SELECT e.bytes::float8, e.parts, to_char(e.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, o.slug FROM katodoc.exports e JOIN katodoc.organizations o ON o.id = e.org_id
           WHERE e.org_id = $1 AND e.id::text = $2 AND e.status = 'ready' AND e.expires_at > now()`, [by.orgId, id]);
        if (!row) throw new AppError("NOT_FOUND", "There is no such export, or its 24 hours are over. Make a new one.");
        await recordEvent(tx, by.orgId, { actor: by.actor, action: "export.download", resource: { type: "export", id } });
        return row;
      });
      const folder = folderOf(by.orgId);
      return {
        filename: `${slug}-${day}.zip`,
        bytes,
        chunks: (async function* () {
          for (let n = 0; n < parts; n++) yield await folder.read(partName(id, n));
        })(),
      };
    },

    /** Files past their day, and files of an export that was given up. */
    async removeExpired(orgId: string): Promise<void> {
      const all = await db.withTenant({ orgId }, async (tx) => {
        await tx.query("UPDATE katodoc.exports SET status = 'expired' WHERE org_id = $1 AND status = 'ready' AND expires_at <= now()", [orgId]);
        await tx.query("UPDATE katodoc.exports SET status = 'failed', finished_at = now() WHERE org_id = $1 AND status IN ('waiting', 'running') AND NOT id = ANY($2::uuid[])", [orgId, [...ours]]);
        return tx.query<Pick<ExportState, "id" | "status">>("SELECT id, status FROM katodoc.exports WHERE org_id = $1", [orgId]);
      });
      const statusOf = new Map(all.map((x) => [x.id, x.status]));
      // An export of ours that failed has removed its own.
      if (all.length) await removeParts(orgId, (id) => statusOf.get(id) === "expired" || (statusOf.get(id) !== "ready" && !ours.has(id)));
    },

    underWay: (orgId: string) => [...underWay.values()].includes(orgId),
    /** When everything asked for so far is done. */
    settled: async () => void (await working),
  };
}

async function* workspaceContents(service: KnowledgeService, at: string, who: Reader): AsyncGenerator<ZipEntry> {
  const files = service.storage.folder("documents");
  for (const name of (await files.list({ deep: true, strict: true })).sort()) {
    const archived = name.startsWith(`${ARCHIVE_DIR}/`);
    if (name === `${ARCHIVE_DIR}/${ARCHIVE_MANIFEST}` || (name.startsWith(".") && !archived)) continue;
    const content = await files.read(name).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined; // deleted meanwhile
      throw err;
    });
    if (content) yield { name: archived ? `${at}/archived-documents/${name.slice(ARCHIVE_DIR.length + 1)}` : `${at}/documents/${name}`, content };
  }

  const { files: active, archived, notIndexed = [] } = await service.documents(who);
  const all = [...(active ?? []), ...archived, ...notIndexed];
  const documents = await Promise.all(all.map(async (d) => ({ ...d, readers: (d as { access?: string }).access === "restricted" ? (await service.documentAccess(d.source).catch(() => ({ readers: [] }))).readers : null })));
  yield json(`${at}/documents.json`, documents);
  yield {
    name: `${at}/documents.csv`,
    content: csvTable(["file", "title", "status", "access", "readers", "version", "uploaded at", "uploaded by", "sha256"], documents.map((d) => {
      const x = d as Record<string, unknown>;
      const cell = (v: unknown) => (v === undefined || v === null ? null : String(v));
      return [d.source, cell(x["title"]), d.status, cell(x["access"]), d.readers?.map((r) => r.name).join("; ") ?? null, cell(x["version"]), cell(x["uploadedAt"]), cell(x["uploadedBy"]), cell(x["sha256"])];
    })),
  };

  const obligations = await service.obligations(who);
  yield json(`${at}/obligations.json`, obligations);
  yield { name: `${at}/obligations.csv`, content: registerToCsv(obligations) };

  const records = await service.everyRecord();
  yield json(`${at}/records.json`, records);
  yield { name: `${at}/records.csv`, content: extractionResultsToCsv(records.map(({ file, result }) => ({ file, result }))) };

  const log = service.storage.folder("audit");
  for (const day of (await log.list()).filter((n) => AUDIT_FILE.test(n)).sort()) yield { name: `${at}/questions-log/${day}`, content: (await log.readLines(day)).map((l) => `${l}\n`).join("") };
}

const json = (name: string, value: unknown): ZipEntry => ({ name, content: `${JSON.stringify(value, null, 2)}\n` });

function* table(name: string, rows: object[]): Generator<ZipEntry> {
  yield json(`${name}.json`, rows);
  const columns = Object.keys(rows[0] ?? {});
  yield { name: `${name}.csv`, content: csvTable(columns, rows.map((r) => columns.map((c) => cellOf((r as Record<string, unknown>)[c])))) };
}
const cellOf = (v: unknown) => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : typeof v === "number" || typeof v === "boolean" ? v : String(v));

const readme = (name: string) => `Everything KatoDoc keeps for ${name}

organization.json   the organisation, its workspaces and how long things are kept
members, invites, access-keys, workspace-members
security-log        who did what: sign-ins, members, keys, documents, settings
workspaces/<name>/
  documents/            the original files, as they were uploaded
  archived-documents/   files that were archived
  documents             version, who uploaded it, who may read it
  obligations           the register, with what people confirmed or changed
  records               what was read from files, of everybody
  questions-log/        questions, answers and quotes, one file for each day

Lists are there twice: as .json, complete, and as .csv for a spreadsheet.
In the .csv files, a cell that a spreadsheet would run as a formula starts with '.
Not in here: the search index, which is made from the documents, and technical logs without content.

These files are not encrypted any more. Keep them where only the right people can open them.
`;
