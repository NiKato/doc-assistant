/** An organisation's workspaces, one for each client or matter, and who may open them. */
import type { Database, Tx } from "../db/database";
import { AppError } from "../errors";
import { countAlone } from "./limits";
import { asManager, type Manager } from "./members";
import { recordEvent } from "./securityLog";

/** Each has files, an index and records of its own, which the server goes through every day. */
export const MOST_WORKSPACES = 200;

/** "restricted": the owners, the admins and these people. Otherwise everybody in the organisation. */
export type WorkspaceInput = { name: string } & ({ access: "organization" } | { access: "restricted"; people: string[] });

export interface WorkspaceEntry {
  address: string;
  name: string;
  access: "organization" | "restricted";
  people: { id: string; name: string }[];
}

/** The name in small letters, digits and hyphens, with a number behind it if that is taken. It stays when the name changes: links lead there. */
export function addressFor(name: string, taken: ReadonlySet<string>): string {
  const plain = name.toLowerCase().replaceAll("đ", "d").replaceAll("ß", "ss").replaceAll("ł", "l").replaceAll("ø", "o").replaceAll("æ", "ae").normalize("NFKD").replace(/\p{M}/gu, "");
  // Short enough for the number: an address has at most 40 characters.
  const base = plain.replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, 36).replace(/-$/, "") || "workspace";
  for (let n = 1; ; n++) {
    const address = n === 1 ? base : `${base}-${n}`;
    if (!taken.has(address)) return address;
  }
}

/** Every workspace of the organisation. What one person may open: workspacesFor in organizations.ts. */
export const listWorkspaces = (db: Database, by: Manager): Promise<WorkspaceEntry[]> =>
  asManager(db, by, "workspaces.manage", (tx) =>
    tx.query(
      `SELECT w.slug AS address, w.name, w.access,
         coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name) ORDER BY u.name, u.id) FILTER (WHERE u.id IS NOT NULL), '[]') AS people
       FROM katodoc.workspaces w
       LEFT JOIN katodoc.workspace_members x ON x.org_id = w.org_id AND x.workspace_id = w.id
       LEFT JOIN katodoc_auth."user" u ON u.id = x.user_id
       WHERE w.org_id = $1 GROUP BY w.id ORDER BY w.name, w.id`,
      [by.orgId],
    ));

/** In the list one chooses from, two with the same name can't be told apart. */
function refuseSameName(others: { name: string }[], name: string): void {
  if (others.some((w) => w.name.toLowerCase() === name.toLowerCase())) throw new AppError("CONFLICT", `There is already a workspace called "${name}".`);
}

/** Makes the list what it should be, with one log entry for each person added or taken off. */
async function setPeople(tx: Tx, by: Manager, workspaceId: string, wanted: string[]): Promise<void> {
  const note = (action: string, userId: string) => recordEvent(tx, by.orgId, { actor: by.actor, action, resource: { type: "workspace_person", id: `${workspaceId}/${userId}` } });
  const list = [...new Set(wanted)];
  const members = await tx.query("SELECT user_id FROM katodoc.memberships WHERE org_id = $1 AND user_id = ANY($2)", [by.orgId, list]);
  if (members.length !== list.length) throw new AppError("INPUT", "Somebody on the list is not a member of this organisation. Nothing was changed.");
  const gone = await tx.query<{ id: string }>("DELETE FROM katodoc.workspace_members WHERE org_id = $1 AND workspace_id = $2 AND user_id <> ALL($3) RETURNING user_id AS id", [by.orgId, workspaceId, list]);
  const added = await tx.query<{ id: string }>(
    "INSERT INTO katodoc.workspace_members (org_id, workspace_id, user_id) SELECT $1, $2, unnest($3::text[]) ON CONFLICT DO NOTHING RETURNING user_id AS id", [by.orgId, workspaceId, list]);
  for (const { id } of gone) await note("workspace.remove_person", id);
  for (const { id } of added) await note("workspace.add_person", id);
}

export const createWorkspace = (db: Database, by: Manager, input: WorkspaceInput): Promise<{ address: string; name: string }> =>
  asManager(db, by, "workspaces.manage", async (tx) => {
    // One at a time, so that neither the name, nor the address, nor the last free place is given twice.
    await countAlone(tx, by.orgId);
    const others = await tx.query<{ address: string; name: string }>("SELECT slug AS address, name FROM katodoc.workspaces WHERE org_id = $1", [by.orgId]);
    if (others.length >= MOST_WORKSPACES) throw new AppError("LIMIT_REACHED", `An organisation can have ${MOST_WORKSPACES} workspaces, and yours has them all.`);
    refuseSameName(others, input.name);
    const address = addressFor(input.name, new Set(others.map((w) => w.address)));
    const [made] = await tx.query<{ id: string }>("INSERT INTO katodoc.workspaces (org_id, slug, name, access) VALUES ($1, $2, $3, $4) RETURNING id", [by.orgId, address, input.name, input.access]);
    const resource = { type: "workspace", id: made!.id };
    await recordEvent(tx, by.orgId, { actor: by.actor, action: "workspace.create", resource });
    if (input.access === "restricted") {
      await recordEvent(tx, by.orgId, { actor: by.actor, action: "workspace.restrict", resource });
      await setPeople(tx, by, made!.id, input.people);
    }
    return { address, name: input.name };
  });

/** Its name and who may open it, both each time. Whoever is no longer allowed is refused from the next request on. */
export const changeWorkspace = (db: Database, by: Manager, address: string, input: WorkspaceInput): Promise<void> =>
  asManager(db, by, "workspaces.manage", async (tx) => {
    await countAlone(tx, by.orgId);
    const all = await tx.query<{ id: string; address: string; name: string; access: string }>("SELECT id, slug AS address, name, access FROM katodoc.workspaces WHERE org_id = $1", [by.orgId]);
    const now = all.find((w) => w.address === address);
    if (!now) throw new AppError("NOT_FOUND", "No such workspace.");
    refuseSameName(all.filter((w) => w !== now), input.name);
    await tx.query("UPDATE katodoc.workspaces SET name = $3, access = $4 WHERE org_id = $1 AND id = $2", [by.orgId, now.id, input.name, input.access]);
    const note = (action: string) => recordEvent(tx, by.orgId, { actor: by.actor, action, resource: { type: "workspace", id: now.id } });
    if (input.name !== now.name) await note("workspace.rename");
    if (input.access !== now.access) await note(input.access === "restricted" ? "workspace.restrict" : "workspace.open");
    if (input.access === "restricted") await setPeople(tx, by, now.id, input.people);
    // Without entries of their own: opening it took nothing from them.
    else await tx.query("DELETE FROM katodoc.workspace_members WHERE org_id = $1 AND workspace_id = $2", [by.orgId, now.id]);
  });
