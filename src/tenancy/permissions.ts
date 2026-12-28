/** What each role may do in a workspace. The only place that decides it. */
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

export function can(who: { role: Role; operator: boolean }, permission: Permission): boolean {
  const granted: readonly Role[] | "operator" = GRANTS[permission];
  return granted === "operator" ? who.operator : granted.includes(who.role);
}
