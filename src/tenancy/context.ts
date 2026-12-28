/** Who is asking, and in which workspace. Made once per request from the key or session, never from what a request claims. */
import type { Role } from "./permissions";
import type { Actor } from "./securityLog";

export interface WorkspaceRef {
  orgId: string;
  workspaceId: string;
}

export interface TenantContext extends WorkspaceRef {
  /** The key's label today: also the owner of saved records, and the name in the audit log. */
  userId: string;
  role: Role;
  /** Runs this installation, as opposed to an organisation in it. */
  operator: boolean;
  /** Where the request came from, for the security log. */
  from?: Actor["from"];
}

/** An installation for one client has one workspace, and it is this one. */
export const LOCAL: WorkspaceRef = { orgId: "local", workspaceId: "main" };
