/** The documents of one workspace in the database. File names, sizes and dates only; text stays in the encrypted files. */
import type { Database, Tx } from "../db/database";
import { AppError } from "../errors";
import type { Access, DocumentAccess, DocumentBook, DocumentDetails, DocumentVersion, Reader } from "../library/book";
import type { WorkspaceRef } from "./context";
import { assertFits, countAlone, type Defaults, stored } from "./limits";
import { readsEveryDocument } from "./permissions";
import { type Actor, recordEvent } from "./securityLog";

const actor = ({ userId, from }: Reader): Actor => ({ ...(userId.startsWith("key:") ? { type: "api_key", id: userId.slice(4) } : { type: "user", id: userId }), ...(from && { from }) });

export function documentBook(db: Database, ref: WorkspaceRef, limits: Defaults = {}): DocumentBook {
  const { orgId, workspaceId } = ref;
  const within = <T>(work: (tx: Tx) => Promise<T>) => db.withTenant(ref, work);
  const event = (tx: Tx, who: Reader, action: string, id: string, type = "document") => recordEvent(tx, orgId, { actor: actor(who), action, resource: { type, id } });

  const idOf = async (tx: Tx, source: string) => {
    const [row] = await tx.query<{ id: string }>("SELECT id FROM katodoc.documents WHERE workspace_id = $1 AND source = $2 FOR UPDATE", [workspaceId, source]);
    return row?.id;
  };
  /** Its row, made if it has none. Restricting is one-way here: an upload never opens a document. */
  const enter = async (tx: Tx, source: string, restricted: boolean, status: DocumentDetails["status"]) => {
    const [row] = await tx.query<{ id: string; made: boolean }>(
      `INSERT INTO katodoc.documents AS d (org_id, workspace_id, source, access, status) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id, source) DO UPDATE SET access = CASE WHEN $4 = 'restricted' THEN 'restricted' ELSE d.access END
       RETURNING d.id, d.xmax = 0 AS made`,
      [orgId, workspaceId, source, restricted ? "restricted" : "workspace", status],
    );
    return row!;
  };
  const accessOf = async (tx: Tx, source: string): Promise<DocumentAccess> => {
    const [row] = await tx.query<{ id: string; access: Access }>("SELECT id, access FROM katodoc.documents WHERE workspace_id = $1 AND source = $2", [workspaceId, source]);
    if (!row) return { source, access: "restricted", readers: [] };
    const readers = await tx.query<{ id: string; name: string }>(
      `SELECT u.id, u.name FROM katodoc.document_grants g JOIN katodoc_auth."user" u ON u.id = g.user_id WHERE g.org_id = $1 AND g.document_id = $2 ORDER BY u.name, u.id`,
      [orgId, row.id],
    );
    return { source, access: row.access, readers };
  };

  return {
    async names(ids) {
      const [keys, people] = [ids.filter((id) => id.startsWith("key:")).map((id) => id.slice(4)), ids.filter((id) => !id.startsWith("key:"))];
      const rows = await within((tx) =>
        tx.query<{ id: string; name: string }>(
          `SELECT u.id, u.name FROM katodoc_auth."user" u WHERE u.id = ANY($2)
           UNION ALL SELECT 'key:' || k.id, k.label FROM katodoc.api_keys k WHERE k.org_id = $1 AND k.id::text = ANY($3)`,
          [orgId, people, keys],
        ),
      );
      return Object.fromEntries(rows.map((r) => [r.id, r.name]));
    },

    async readable({ userId, role }) {
      if (role && readsEveryDocument(role)) return "all";
      const rows = await within((tx) =>
        tx.query<{ source: string }>(
          `SELECT d.source FROM katodoc.documents d WHERE d.workspace_id = $1 AND (d.access = 'workspace'
             OR EXISTS (SELECT FROM katodoc.document_grants g WHERE g.org_id = d.org_id AND g.document_id = d.id AND g.user_id = $2))`,
          [workspaceId, userId],
        ),
      );
      return new Set(rows.map((r) => r.source));
    },

    async prepare(source, restricted, bytes) {
      const { id, made } = await within(async (tx) => {
        await countAlone(tx, orgId);
        const before = await stored(tx, orgId);
        const entry = await enter(tx, source, restricted, "indexing");
        await tx.query("UPDATE katodoc.documents SET incoming_bytes = $2 WHERE id = $1", [entry.id, bytes]);
        await assertFits(tx, orgId, before, limits);
        return entry;
      });
      return {
        undo: () =>
          within(async (tx) => {
            await tx.query("UPDATE katodoc.documents SET incoming_bytes = NULL WHERE id = $1", [id]);
            if (made) await tx.query("DELETE FROM katodoc.documents WHERE id = $1 AND status = 'indexing' AND NOT EXISTS (SELECT FROM katodoc.document_versions v WHERE v.document_id = $1)", [id]);
          }),
      };
    },

    uploaded: (who, source, { sha256, bytes }) =>
      within(async (tx) => {
        const id = await idOf(tx, source);
        if (!id) return; // deleted again in the meantime
        await tx.query(
          `INSERT INTO katodoc.document_versions (org_id, document_id, version, sha256, bytes, uploaded_by)
           SELECT $1, $2, coalesce(max(v.version), 0) + 1, decode($3, 'hex'), $4, $5 FROM katodoc.document_versions v WHERE v.document_id = $2
           HAVING (SELECT l.sha256 FROM katodoc.document_versions l WHERE l.document_id = $2 ORDER BY l.version DESC LIMIT 1) IS DISTINCT FROM decode($3, 'hex')`,
          [orgId, id, sha256, bytes, who.userId],
        );
        await tx.query("UPDATE katodoc.documents SET incoming_bytes = NULL WHERE id = $1", [id]);
        await event(tx, who, "document.upload", id);
      }),

    indexed: ({ ready, failed, archived }) =>
      within(async (tx) => {
        // One that is on none of the lists is being uploaded right now, or its file is gone.
        await tx.query(
          `UPDATE katodoc.documents d SET status = n.status FROM (
             SELECT id, CASE WHEN source = ANY($2) THEN 'ready' WHEN source = ANY($3) THEN 'failed' WHEN source = ANY($4) THEN 'archived'
               WHEN status = 'indexing' THEN 'indexing' ELSE 'failed' END AS status
             FROM katodoc.documents WHERE workspace_id = $1) n
           WHERE d.id = n.id AND d.status <> n.status`,
          [workspaceId, ready, failed, archived],
        );
      }),

    removed: (who, sources) =>
      within(async (tx) => {
        const gone = await tx.query<{ id: string }>("DELETE FROM katodoc.documents WHERE workspace_id = $1 AND source = ANY($2) RETURNING id", [workspaceId, sources]);
        for (const { id } of gone) await event(tx, who, "document.delete", id);
      }),

    async details() {
      const rows = await within((tx) =>
        tx.query<Pick<DocumentDetails, "access" | "status"> & { source: string; versions: DocumentVersion[] }>(
          `SELECT d.source, d.access, d.status, coalesce(jsonb_agg(jsonb_build_object('version', v.version, 'sha256', encode(v.sha256, 'hex'), 'bytes', v.bytes,
               'uploadedAt', to_char(v.uploaded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'uploadedBy', coalesce(u.name, k.label)) ORDER BY v.version DESC)
               FILTER (WHERE v.version IS NOT NULL), '[]') AS versions
           FROM katodoc.documents d
           LEFT JOIN katodoc.document_versions v ON v.org_id = d.org_id AND v.document_id = d.id
           LEFT JOIN katodoc_auth."user" u ON u.id = v.uploaded_by
           LEFT JOIN katodoc.api_keys k ON 'key:' || k.id = v.uploaded_by AND k.org_id = d.org_id
           WHERE d.workspace_id = $1 GROUP BY d.id`,
          [workspaceId],
        ),
      );
      return new Map(rows.map(({ source, ...d }) => [source, d]));
    },

    access: (source) => within((tx) => accessOf(tx, source)),

    setAccess: (who, source, access, readers) =>
      within(async (tx) => {
        const { id } = await enter(tx, source, true, "ready");
        await tx.query("UPDATE katodoc.documents SET access = $2 WHERE id = $1", [id, access]);
        await tx.query("DELETE FROM katodoc.document_grants WHERE org_id = $1 AND document_id = $2", [orgId, id]);
        const wanted = [...new Set(readers)];
        const given = await tx.query("INSERT INTO katodoc.document_grants (org_id, document_id, user_id) SELECT org_id, $2, user_id FROM katodoc.memberships WHERE org_id = $1 AND user_id = ANY($3) RETURNING user_id", [orgId, id, wanted]);
        if (given.length !== wanted.length) throw new AppError("INPUT", "Somebody on the list is not a member of this organisation. Nothing was changed.");
        await event(tx, who, access === "restricted" ? "document.restrict" : "document.open", id);
        return accessOf(tx, source);
      }),

    downloaded: (who, source) =>
      within(async (tx) => {
        const id = await idOf(tx, source);
        await event(tx, who, "document.download", id ?? "unknown");
      }),

    async redactsPersonal() {
      const [row] = await within((tx) => tx.query<{ on: boolean }>(`SELECT redact_personal AS "on" FROM katodoc.workspaces WHERE id = $1`, [workspaceId]));
      return row!.on;
    },

    setRedactsPersonal: (who, on) =>
      within(async (tx) => {
        await tx.query("UPDATE katodoc.workspaces SET redact_personal = $2 WHERE id = $1", [workspaceId, on]);
        await event(tx, who, on ? "workspace.redact_personal" : "workspace.keep_personal", workspaceId, "workspace");
      }),
  };
}
