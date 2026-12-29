/**
 * Every route for accounts and organisations. Each says who may call it; server/auth/handler.ts checks that before the
 * handler runs, and a route that doesn't say so doesn't compile. In a body, only the fields named here are accepted.
 */
import { z } from "zod";
import type { Database } from "../../src/db/database";
import { AppError } from "../../src/errors";
import { createKey, listKeys, revokeKey } from "../../src/tenancy/apiKeys";
import type { TenantContext } from "../../src/tenancy/context";
import { acceptInvite, findInvite, invite, openInvites, revokeInvite } from "../../src/tenancy/invites";
import { asManager, changeRole, leave, listMembers, type Manager, removeMember } from "../../src/tenancy/members";
import { type Defaults, usageOf } from "../../src/tenancy/limits";
import { daysKept, DELETE_AFTER_DAYS, retentionOf, SECURITY_LOG_MIN_DAYS, setRetention, startDeletion, stopDeletion } from "../../src/tenancy/lifecycle";
import type { Exports } from "../../src/tenancy/exports";
import { needsSecondFactor, type OrgPermission, type Permission, type Role, ROLES } from "../../src/tenancy/permissions";
import { workspacesFor } from "../../src/tenancy/organizations";
import { checkLog, readLog } from "../../src/tenancy/logReview";
import type { WorkspaceRegistry } from "../../src/tenancy/registry";
import { type Actor, recordForPerson } from "../../src/tenancy/securityLog";
import { changeWorkspace, createWorkspace, listWorkspaces } from "../../src/tenancy/workspaces";
import { HttpError, LargeFile } from "../http";
import type { Method } from "../routes/route";
import type { Workspace } from "../workspace";
import { type Accounts, type Caller, PASSWORD, type Person } from "./accounts";
import { addressKey, type Attempts } from "./attempts";
import { deletionStartedMail, inviteMail, type Mailer } from "./email";

export interface Deps {
  db: Database;
  accounts: Accounts;
  mailer: Mailer;
  attempts: Attempts;
  publicUrl: string;
  /** Where the organisations' folders are. */
  root: string;
  workspaces: WorkspaceRegistry<Workspace>;
  exports: Exports;
  /** What an organisation may use, unless the operator set something else for it. */
  orgLimits: Defaults;
  /** Days the server keeps things if an organisation asks for nothing shorter. 0: forever. */
  serverKeeps: { questions: number; records: number };
  log: (line: Record<string, unknown>) => void;
}

export interface Request {
  caller: Caller;
  from: NonNullable<Actor["from"]>;
  params: Record<string, string>;
  query: URLSearchParams;
  /** The body, if it is what the schema says. */
  body<S extends z.ZodType>(schema: S): Promise<z.infer<S>>;
  setCookies(cookies: string[]): void;
}
export interface KeyHolder {
  keyId: string;
  label: string;
  role: Role;
}
export interface Membership extends Manager {
  slug: string;
  name: string;
  role: Role;
}

type Handle<Extra> = (r: Request & Extra, d: Deps) => unknown;
export type AuthRoute = { method: Method; path: string } & (
  | { for: "anyone"; handle: Handle<{ person: Person | undefined }> }
  /** Signed in, whatever the organisation. */
  | { for: "person"; handle: Handle<{ person: Person }> }
  | { for: "person or key"; handle: Handle<{ person?: Person; key?: KeyHolder }> }
  /** Signed in, and in the organisation the address names. An access key never is. */
  | { for: "member"; permission: OrgPermission; handle: Handle<{ person: Person; org: Membership }> }
  /** Signed in or with a key, and allowed into the workspace the address names. */
  | { for: "workspace"; permission: Permission; handle: Handle<{ ctx: TenantContext }> }
);

const email = z.string().trim().toLowerCase().max(320).pipe(z.email("must be an email address"));
const password = z.string().min(1).max(PASSWORD.max);
const newPassword = z.string().min(PASSWORD.min, `needs at least ${PASSWORD.min} characters`).max(PASSWORD.max);
const code = z.string().trim().min(6).max(20);
const token = z.string().min(1).max(200);
const name = z.string().trim().min(1).max(100).regex(/^\P{C}*$/u, "can't contain control characters");
const role = z.enum(ROLES);
const workspace = z.discriminatedUnion("access", [
  z.strictObject({ name, access: z.literal("organization") }),
  z.strictObject({ name, access: z.literal("restricted"), people: z.array(z.string().min(1).max(200)).max(1000) }),
]);

/** One attempt that counts against the address, and against somebody already signed in. */
function guess(r: Request, d: Deps, person?: Person) {
  d.attempts.take("address", addressKey(r.caller.ip));
  return person ? d.attempts.take("person", person.id) : undefined;
}

/**
 * What somebody did with their account, for the owners and admins of their organisations. It has happened by then, so
 * an entry that can't be written is reported to the operator and doesn't turn the answer into an error.
 */
const note = (r: Request, d: Deps, userId: string, action: string, outcome: "ok" | "refused" = "ok") =>
  recordForPerson(d.db, userId, { action, outcome, from: r.from }).catch((err) => d.log({ level: "error", msg: "not in the security log", action, error: String(err) }));

const account: AuthRoute[] = [
  {
    method: "POST", path: "/auth/sign-in", for: "anyone",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ email, password }));
      guess(r, d);
      const attempt = d.attempts.take("account", input.email);
      const { codeNeeded, cookies } = await d.accounts.signIn(r.caller, input.email, input.password).catch((err) => {
        // Not waited for: how long it takes would tell whether the address has an account.
        if (err instanceof HttpError && err.code === "SIGN_IN_FAILED") {
          d.accounts.idOf(input.email).then((id) => (id ? note(r, d, id, "person.sign_in", "refused") : undefined), (e) => d.log({ level: "error", msg: "not in the security log", action: "person.sign_in", error: String(e) }));
        }
        throw err;
      });
      attempt.forgive();
      r.setCookies(cookies);
      const id = await d.accounts.idOf(input.email);
      // A right password with no sign-in after it: somebody knows the password and doesn't have the phone.
      if (id) await note(r, d, id, codeNeeded ? "person.password_right" : "person.sign_in");
      return { status: codeNeeded ? "code_needed" : "ok" };
    },
  },
  {
    method: "POST", path: "/auth/code", for: "anyone",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ code }));
      guess(r, d);
      const { userId, cookies } = await d.accounts.finishSignIn(r.caller, input.code);
      r.setCookies(cookies);
      await note(r, d, userId, "person.sign_in");
      return { status: "ok" };
    },
  },
  {
    method: "POST", path: "/auth/sign-out", for: "anyone",
    async handle(r, d) {
      r.setCookies(await d.accounts.signOut(r.caller));
      return { status: "ok" };
    },
  },
  {
    method: "POST", path: "/auth/forgot", for: "anyone",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ email }));
      guess(r, d);
      d.attempts.take("resetMail", input.email);
      // Answered before anything is looked up: neither the answer nor its time says whether there is an account.
      void d.accounts.askForReset(r.caller, input.email).catch((err) => d.log({ level: "error", msg: "password reset", error: String(err) }));
      return { status: "ok", message: "If there is an account for this address, a link is on its way." };
    },
  },
  {
    method: "POST", path: "/auth/reset", for: "anyone",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ token, password: newPassword }));
      guess(r, d);
      await d.accounts.resetPassword(r.caller, input.token, input.password);
      return { status: "ok" };
    },
  },
  {
    method: "GET", path: "/me", for: "person or key",
    async handle({ person, key }, d) {
      if (!person) return { key: { label: key!.label, role: key!.role } };
      const [organizations, leaving] = await Promise.all([d.db.find.organizations(person.id), d.db.find.leaving(person.id)]);
      return {
        name: person.name, email: person.email, secondFactor: person.secondFactor,
        organizations: await Promise.all(organizations.map(async (o) => {
          const secondFactorNeeded = needsSecondFactor(o.role) && !person.secondFactor;
          return { address: o.slug, name: o.name, role: o.role, secondFactorNeeded, workspaces: secondFactorNeeded ? [] : await workspacesFor(d.db, o, person.id) };
        })),
        /** Their own organisations that are about to be deleted. They can still keep them. */
        ...(leaving.length && { leaving: leaving.map((o) => ({ address: o.slug, name: o.name, deletesAt: o.deletesAt })) }),
      };
    },
  },
  {
    method: "POST", path: "/me/password", for: "person",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ current: password, new: newPassword }));
      const attempt = guess(r, d, r.person);
      r.setCookies(await d.accounts.changePassword(r.caller, r.person, input.current, input.new));
      attempt?.forgive();
      await note(r, d, r.person.id, "person.change_password");
      return { status: "ok" };
    },
  },
  {
    method: "POST", path: "/me/sign-out-everywhere", for: "person",
    async handle(r, d) {
      r.setCookies(await d.accounts.signOutEverywhere(r.caller, r.person));
      return { status: "ok" };
    },
  },
  {
    method: "POST", path: "/me/second-factor", for: "person",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ password }));
      const attempt = guess(r, d, r.person);
      const started = await d.accounts.startSecondFactor(r.caller, input.password);
      attempt?.forgive();
      return started;
    },
  },
  {
    method: "POST", path: "/me/second-factor/confirm", for: "person",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ code: z.string().trim().regex(/^\d{6}$/, "is the six digits the app shows") }));
      if (r.person.secondFactor) throw new HttpError(409, "CONFLICT", "The second factor is already on. Remove it first.");
      const attempt = guess(r, d, r.person);
      r.setCookies(await d.accounts.confirmSecondFactor(r.caller, r.person, input.code));
      attempt?.forgive();
      await note(r, d, r.person.id, "person.add_second_factor");
      return { status: "ok" };
    },
  },
  {
    method: "POST", path: "/me/second-factor/remove", for: "person",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ password, code }));
      const attempt = guess(r, d, r.person);
      r.setCookies(await d.accounts.removeSecondFactor(r.caller, input.password, input.code));
      attempt?.forgive();
      await note(r, d, r.person.id, "person.remove_second_factor");
      return { status: "ok" };
    },
  },
  {
    method: "POST", path: "/me/backup-codes", for: "person",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ password }));
      const attempt = guess(r, d, r.person);
      const backupCodes = await d.accounts.newBackupCodes(r.caller, input.password);
      attempt?.forgive();
      await note(r, d, r.person.id, "person.new_backup_codes");
      return { backupCodes };
    },
  },
];

const invites: AuthRoute[] = [
  {
    // POST, so that the token is in no address and no log.
    method: "POST", path: "/invites/look", for: "anyone",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ token }));
      guess(r, d);
      const found = await findInvite(d.db, input.token);
      return { organization: found.orgName, email: found.email, role: found.role, hasAccount: await d.accounts.hasAccount(found.email) };
    },
  },
  {
    method: "POST", path: "/invites/accept", for: "anyone",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ token, name: name.optional(), password: newPassword.optional() }));
      guess(r, d);
      if (r.person) return joined(await acceptInvite(d.db, input.token, r.person, r.from), r.person.secondFactor);

      const found = await findInvite(d.db, input.token);
      const signInFirst = () => new HttpError(409, "SIGN_IN_FIRST", "You already have an account. Sign in, then open the link again.");
      if (await d.accounts.hasAccount(found.email)) throw signInFirst();
      if (!input.name || !input.password) throw new HttpError(400, "INPUT", "Give your name and choose a password.");
      const person = await d.accounts.createPerson({ email: found.email, name: input.name, password: input.password });
      if (!person) throw signInFirst();
      const accepted = await acceptInvite(d.db, input.token, person, r.from);
      r.setCookies((await d.accounts.signIn(r.caller, person.email, input.password)).cookies);
      return joined(accepted, false);
    },
  },
  { method: "GET", path: "/o/:org/invites", for: "member", permission: "members.manage", handle: async ({ org }, d) => ({ invites: await openInvites(d.db, org) }) },
  {
    method: "POST", path: "/o/:org/invites", for: "member", permission: "members.manage",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ email, role }));
      d.attempts.take("invites", r.org.orgId);
      const made = await invite(d.db, r.org, input);
      const emailed = await d.mailer.send(inviteMail(d.publicUrl, made, r.org.name)).then(
        () => true,
        (err: Error) => (d.log({ level: "error", msg: "email not sent", invite: made.id, error: err.message }), false),
      );
      return { id: made.id, email: made.email, role: made.role, expiresAt: made.expiresAt, emailed };
    },
  },
  {
    method: "DELETE", path: "/o/:org/invites/:id", for: "member", permission: "members.manage",
    async handle({ org, params }, d) {
      await revokeInvite(d.db, org, params["id"]!);
      return { status: "ok" };
    },
  },
];
const joined = (a: { role: Role }, secondFactor: boolean) => ({ status: "ok", role: a.role, secondFactorNeeded: needsSecondFactor(a.role) && !secondFactor });

const organization: AuthRoute[] = [
  { method: "GET", path: "/o/:org", for: "member", permission: "organization.see", handle: async ({ org }, d) => {
    const own = await d.db.withTenant(org, (tx) => retentionOf(tx, org.orgId));
    // For everybody: people may know how long their questions are kept. 0: forever.
    const daysKeptHere = { questions: daysKept(own.questions, d.serverKeeps.questions), records: daysKept(own.records, d.serverKeeps.records), securityLog: own.securityLog ?? 0 };
    return { address: org.slug, name: org.name, role: org.role, daysKept: daysKeptHere };
  } },
  { method: "POST", path: "/o/:org/leave", for: "member", permission: "organization.see", handle: ({ org }, d) => leave(d.db, org) },
  { method: "GET", path: "/o/:org/members", for: "member", permission: "members.manage", handle: async ({ org }, d) => ({ members: await listMembers(d.db, org) }) },
  {
    method: "POST", path: "/o/:org/members/:user", for: "member", permission: "members.manage",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ role }));
      await changeRole(d.db, r.org, r.params["user"]!, input.role);
      return { status: "ok" };
    },
  },
  {
    method: "DELETE", path: "/o/:org/members/:user", for: "member", permission: "members.manage",
    handle({ org, params }, d) {
      if (params["user"] === org.userId) throw new AppError("INPUT", "To go yourself, leave the organisation instead.");
      return removeMember(d.db, org, params["user"]!);
    },
  },
  { method: "GET", path: "/o/:org/workspaces", for: "member", permission: "workspaces.manage", handle: async ({ org }, d) => ({ workspaces: await listWorkspaces(d.db, org) }) },
  { method: "POST", path: "/o/:org/workspaces", for: "member", permission: "workspaces.manage", handle: async (r, d) => createWorkspace(d.db, r.org, await r.body(workspace)) },
  {
    method: "POST", path: "/o/:org/workspaces/:workspace", for: "member", permission: "workspaces.manage",
    async handle(r, d) {
      await changeWorkspace(d.db, r.org, r.params["workspace"]!, await r.body(workspace));
      return { status: "ok" };
    },
  },
  { method: "GET", path: "/o/:org/keys", for: "member", permission: "keys.manage", handle: async ({ org }, d) => ({ keys: await listKeys(d.db, org) }) },
  {
    method: "POST", path: "/o/:org/keys", for: "member", permission: "keys.manage",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ label: name, role: z.enum(["admin", "member", "viewer"]), workspace: z.string().max(40), days: z.int().min(1).max(730).default(365) }));
      return createKey(d.db, r.org, input);
    },
  },
  {
    method: "DELETE", path: "/o/:org/keys/:id", for: "member", permission: "keys.manage",
    async handle({ org, params }, d) {
      await revokeKey(d.db, org, params["id"]!);
      return { status: "ok" };
    },
  },
  {
    method: "GET", path: "/o/:org/log", for: "member", permission: "log.read",
    async handle({ org, query }, d) {
      const page = z.object({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).safeParse(Object.fromEntries(query));
      if (!page.success) throw new HttpError(400, "INPUT", "before must be an entry's number, and limit 1 to 500.");
      return { entries: await readLog(d.db, org, page.data) };
    },
  },
  {
    method: "GET", path: "/o/:org/usage", for: "member", permission: "log.read",
    handle: ({ org }, d) => asManager(d.db, org, "log.read", async (tx) => ({ usage: await usageOf(tx, org.orgId, d.orgLimits), daysKept: await retentionOf(tx, org.orgId) })),
  },
  {
    method: "POST", path: "/o/:org/retention", for: "member", permission: "retention.manage",
    async handle(r, d) {
      // All three each time: a time left out by mistake must not be changed unnoticed.
      const days = (min: number) => z.int().min(min).max(3650).nullable();
      const want = await r.body(z.strictObject({ questions: days(1), records: days(1), securityLog: days(SECURITY_LOG_MIN_DAYS) }));
      await setRetention(d.db, r.org, want);
      return { status: "ok", daysKept: want };
    },
  },
  {
    method: "POST", path: "/o/:org/exports", for: "member", permission: "organization.export",
    async handle(r, d) {
      const attempt = d.attempts.take("exports", r.org.orgId);
      return d.exports.start(r.org).catch((err) => {
        attempt.forgive();
        throw err;
      });
    },
  },
  { method: "GET", path: "/o/:org/exports", for: "member", permission: "organization.export", handle: async ({ org }, d) => ({ export: await d.exports.latest(org) }) },
  {
    method: "GET", path: "/o/:org/exports/:id/file", for: "member", permission: "organization.export",
    async handle({ org, params }, d) {
      const { filename, bytes, chunks } = await d.exports.open(org, params["id"]!);
      return new LargeFile(filename, bytes, chunks);
    },
  },
  {
    method: "POST", path: "/o/:org/delete", for: "member", permission: "organization.delete",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ password, name: z.string().max(200) }));
      const attempt = guess(r, d, r.person);
      await d.accounts.checkPassword(r.caller, input.password);
      attempt?.forgive();
      if (input.name.trim() !== r.org.name.trim()) throw new HttpError(400, "INPUT", "The name isn't the organisation's. Type it as it is written.");
      const { deletesAt, owners } = await startDeletion(d.db, r.org);
      d.workspaces.close(r.org.orgId);
      for (const o of owners) {
        void d.mailer.send(deletionStartedMail(d.publicUrl, o.email, r.org.name, r.person.name, deletesAt)).catch((err: Error) => d.log({ level: "error", msg: "email not sent", subject: "deletion started", error: err.message }));
      }
      return {
        status: "ok", deletesAt,
        message: `Nobody can open this organisation any more. Its data is deleted in ${DELETE_AFTER_DAYS} days; until then an owner can keep it. Not reached: backups made before then, until they are replaced, and what the provider of a cloud model keeps under its own terms.`,
      };
    },
  },
  {
    // Not "member": the organisation can't be found any more, except here and by its owners.
    method: "POST", path: "/me/keep-organization", for: "person",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ address: z.string().max(40) }));
      if (!r.person.secondFactor) throw new HttpError(403, "SECOND_FACTOR_NEEDED", "Owners and admins need a second factor. Set it up first.");
      const found = (await d.db.find.leaving(r.person.id)).find((o) => o.slug === input.address);
      if (!found) throw new AppError("NOT_FOUND", "None of your organisations with this address is about to be deleted.");
      await stopDeletion(d.db, found.orgId, { orgId: found.orgId, userId: r.person.id, actor: { type: "user", id: r.person.id, from: r.from } });
      return { status: "ok" };
    },
  },
  { method: "GET", path: "/o/:org/log/check", for: "member", permission: "log.read", handle: ({ org }, d) => checkLog(d.db, org, d.root) },
  // Documents and questions are under this address too: server/routes/, joined in by server/auth/handler.ts.
  { method: "GET", path: "/o/:org/w/:workspace", for: "workspace", permission: "read", handle: ({ params, ctx }) => ({ organization: params["org"], workspace: params["workspace"], role: ctx.role }) },
];

export const authRoutes: readonly AuthRoute[] = [...account, ...invites, ...organization];
