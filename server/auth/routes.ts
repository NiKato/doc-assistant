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
import { changeRole, leave, listMembers, type Manager, removeMember } from "../../src/tenancy/members";
import { needsSecondFactor, type OrgPermission, type Permission, type Role, ROLES } from "../../src/tenancy/permissions";
import type { Actor } from "../../src/tenancy/securityLog";
import { HttpError } from "../http";
import type { Method } from "../routes/route";
import { type Accounts, type Caller, PASSWORD, type Person } from "./accounts";
import { addressKey, type Attempts } from "./attempts";
import { inviteMail, type Mailer } from "./email";

export interface Deps {
  db: Database;
  accounts: Accounts;
  mailer: Mailer;
  attempts: Attempts;
  publicUrl: string;
  log: (line: Record<string, unknown>) => void;
}

export interface Request {
  caller: Caller;
  from: NonNullable<Actor["from"]>;
  params: Record<string, string>;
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

/** One attempt that counts against the address, and against somebody already signed in. */
function guess(r: Request, d: Deps, person?: Person) {
  d.attempts.take("address", addressKey(r.caller.ip));
  return person ? d.attempts.take("person", person.id) : undefined;
}

const account: AuthRoute[] = [
  {
    method: "POST", path: "/auth/sign-in", for: "anyone",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ email, password }));
      guess(r, d);
      const attempt = d.attempts.take("account", input.email);
      const { codeNeeded, cookies } = await d.accounts.signIn(r.caller, input.email, input.password);
      attempt.forgive();
      r.setCookies(cookies);
      return { status: codeNeeded ? "code_needed" : "ok" };
    },
  },
  {
    method: "POST", path: "/auth/code", for: "anyone",
    async handle(r, d) {
      const input = await r.body(z.strictObject({ code }));
      guess(r, d);
      r.setCookies(await d.accounts.finishSignIn(r.caller, input.code));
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
      const organizations = await d.db.find.organizations(person.id);
      return {
        name: person.name, email: person.email, secondFactor: person.secondFactor,
        organizations: organizations.map((o) => ({ address: o.slug, name: o.name, role: o.role, secondFactorNeeded: needsSecondFactor(o.role) && !person.secondFactor })),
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
  { method: "GET", path: "/o/:org", for: "member", permission: "organization.see", handle: ({ org }) => ({ address: org.slug, name: org.name, role: org.role }) },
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
  // Documents and questions are under this address too: server/routes/, joined in by server/auth/handler.ts.
  { method: "GET", path: "/o/:org/w/:workspace", for: "workspace", permission: "read", handle: ({ params, ctx }) => ({ organization: params["org"], workspace: params["workspace"], role: ctx.role }) },
];

export const authRoutes: readonly AuthRoute[] = [...account, ...invites, ...organization];
