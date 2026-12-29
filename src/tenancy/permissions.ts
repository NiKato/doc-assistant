/** What each role may do, in a workspace and in the organisation. The only place that decides it. */
export const ROLES = ["owner", "admin", "member", "viewer"] as const;
export type Role = (typeof ROLES)[number];

const EVERYONE: readonly Role[] = ROLES;
const WRITERS: readonly Role[] = ["owner", "admin", "member"];
const ADMINS: readonly Role[] = ["owner", "admin"];

const GRANTS = {
  /** Ask questions; see the documents and obligations answers come from. */
  read: EVERYONE,
  /** Read files into records, and keep, change and delete one's own. */
  extract: WRITERS,
  "documents.manage": ADMINS,
  "register.manage": ADMINS,
  "audit.read": ADMINS,
  /** Test sets belong to the installation and name its clients: no role in an organisation includes them. */
  "tests.run": "operator",
} as const satisfies Record<string, readonly Role[] | "operator">;

export type Permission = keyof typeof GRANTS;
export const PERMISSIONS = Object.keys(GRANTS) as Permission[];

/** Belongs to whoever runs the installation. A server for several organisations doesn't have these routes at all. */
export const isOperatorOnly = (permission: Permission): boolean => GRANTS[permission] === "operator";

export function can(who: { role: Role; operator: boolean }, permission: Permission): boolean {
  const granted: readonly Role[] | "operator" = GRANTS[permission];
  return granted === "operator" ? who.operator : granted.includes(who.role);
}

const ORG_GRANTS = {
  "organization.see": EVERYONE,
  /** Members, their roles up to admin, and invites. */
  "members.manage": ADMINS,
  "keys.manage": ADMINS,
  /** Make workspaces, and choose who may open them. Owners and admins can open every one. */
  "workspaces.manage": ADMINS,
  /** Make somebody an owner, or change or remove one. */
  "owners.manage": ["owner"],
  /** The security log, and how much of its limits the organisation has used. */
  "log.read": ADMINS,
  /** How long questions, records and the security log are kept. */
  "retention.manage": ["owner"],
  "organization.export": ["owner"],
  "organization.delete": ["owner"],
} as const satisfies Record<string, readonly Role[]>;

export type OrgPermission = keyof typeof ORG_GRANTS;
export const ORG_PERMISSIONS = Object.keys(ORG_GRANTS) as OrgPermission[];

export const canInOrg = (role: Role, permission: OrgPermission): boolean => (ORG_GRANTS[permission] as readonly Role[]).includes(role);

/** Whether this role may give, change or take away that one. So nobody can grant more than they have. */
export const canGrant = (role: Role, granted: Role): boolean => canInOrg(role, granted === "owner" ? "owners.manage" : "members.manage");

/** Restricted documents too: whoever manages documents could open any of them to themselves anyway. */
export const readsEveryDocument = (role: Role): boolean => can({ role, operator: false }, "documents.manage");

/** Roles that can let others in, or see everything: a password alone isn't enough for them. */
export const needsSecondFactor = (role: Role): boolean => ADMINS.includes(role);
