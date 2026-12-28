/**
 * People, passwords, second factors and sessions, with Better Auth. Its own web routes are not reachable: every
 * request goes through one of the functions here, which use the few of them KatoDoc needs. So sign-up, changing an
 * email address, social sign-in and "trust this device" don't exist, whatever a request says.
 */
import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { hashPassword } from "better-auth/crypto";
import { twoFactor } from "better-auth/plugins/two-factor";
import pg from "pg";
import { checkedUrl } from "../../src/db/connection";
import { HttpError } from "../http";
import type { AccountsConfig } from "./config";
import { type Mailer, passwordChangedMail, resetMail } from "./email";

export const PASSWORD = { min: 12, max: 128 };
const DAY = 86_400;
const IP_HEADER = "x-katodoc-ip";

/** What Better Auth gets to know about a request. Nothing else is passed on. */
export interface Caller {
  ip: string;
  userAgent?: string;
  origin?: string;
  cookie?: string;
}

export interface Person {
  id: string;
  name: string;
  email: string;
  secondFactor: boolean;
}

/** An answer's cookies, for the browser. */
type Cookies = string[];

export type Accounts = ReturnType<typeof openAccounts>;

/** `onReset`: somebody has set a new password with a link from an email. */
export function openAccounts(config: AccountsConfig, mailer: Mailer, log: (line: Record<string, unknown>) => void, onReset?: (userId: string) => Promise<void>) {
  // The same login as the rest of the server; only the schema differs, because Better Auth names tables without one.
  const pool = new pg.Pool({
    connectionString: checkedUrl(config.databaseUrl, "DATABASE_URL"),
    max: 10,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
    application_name: "katodoc accounts",
    options: "-c search_path=katodoc_auth",
  });
  pool.on("error", (err) => log({ level: "warn", msg: "database connection lost", error: err.message }));

  /** Not waited for: how long it takes would tell whether the address has an account. */
  const sendLater = (mail: Parameters<Mailer["send"]>[0]) => void mailer.send(mail).catch((err: Error) => log({ level: "error", msg: "email not sent", subject: mail.subject, error: err.message }));

  /** Unused reset links, and sign-ins waiting for their code: made with the old password, so they end with it. */
  const endPending = (userId: string) => pool.query({ text: 'DELETE FROM katodoc_auth."verification" WHERE "value" = $1', values: [userId] });
  const endSessions = (userId: string, except = "") => pool.query({ text: 'DELETE FROM katodoc_auth."session" WHERE "userId" = $1 AND "token" <> $2', values: [userId, except] });

  const auth = betterAuth({
    appName: "KatoDoc",
    baseURL: config.publicUrl,
    basePath: "/auth",
    secret: config.secret,
    database: pool as never, // its type asks for all of @types/pg; it uses connect() and query()
    emailAndPassword: {
      enabled: true,
      disableSignUp: true, // accounts are made with an invite: createPerson
      minPasswordLength: PASSWORD.min,
      maxPasswordLength: PASSWORD.max,
      resetPasswordTokenExpiresIn: 3600,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, token }) => sendLater(resetMail(config.publicUrl, user.email, token)),
      onPasswordReset: async ({ user }) => {
        await endPending(user.id);
        sendLater(passwordChangedMail(user.email));
        await onReset?.(user.id);
      },
    },
    // Ends after three days without use: a weekend, not a holiday. No copy in the cookie, so ending one works at once.
    session: { expiresIn: 3 * DAY, updateAge: 3600, cookieCache: { enabled: false } },
    verification: { storeIdentifier: "hashed" },
    plugins: [twoFactor({ issuer: "KatoDoc" })],
    advanced: {
      // __Host-: the browser takes the cookie only over https, for this host alone, and no subdomain can set it.
      // Without https (this computer only) browsers refuse that name.
      useSecureCookies: false,
      cookiePrefix: config.secure ? "__Host-katodoc" : "katodoc",
      defaultCookieAttributes: { httpOnly: true, secure: config.secure, sameSite: "lax", path: "/" },
      // Said explicitly: Better Auth switches some of these off by itself when it thinks it is being tested.
      disableCSRFCheck: false,
      disableOriginCheck: false,
      ipAddress: { ipAddressHeaders: [IP_HEADER] },
      database: { generateId: () => randomUUID() },
    },
    rateLimit: { enabled: false }, // server/auth/attempts.ts: per account too, and not three sign-ins per office
    telemetry: { enabled: false },
    logger: { log: (level, message) => level === "error" && log({ level, msg: "accounts", error: message }) },
  });

  async function call(from: Caller, method: "GET" | "POST", path: string, body?: Record<string, unknown>) {
    const headers = new Headers({ [IP_HEADER]: from.ip });
    if (from.cookie) headers.set("cookie", from.cookie);
    if (from.origin) headers.set("origin", from.origin);
    if (from.userAgent) headers.set("user-agent", from.userAgent.slice(0, 400));
    if (body) headers.set("content-type", "application/json");
    const res = await auth.handler(new Request(`${config.publicUrl}/auth${path}`, { method, headers, ...(body && { body: JSON.stringify(body) }) }));
    const text = await res.text();
    const data = (text ? JSON.parse(text) : null) as Record<string, unknown> | null;
    if (!res.ok) throw refusal(res.status, String(data?.["code"] ?? ""));
    return { data, cookies: res.headers.getSetCookie() };
  }

  const idOf = async (email: string): Promise<string | undefined> => (await pool.query<{ id: string }>({ text: 'SELECT "id" FROM katodoc_auth."user" WHERE "email" = $1', values: [email] })).rows[0]?.id;

  const checkCode = (from: Caller, code: string) => call(from, "POST", /^\d{6}$/.test(code) ? "/two-factor/verify-totp" : "/two-factor/verify-backup-code", { code });

  return {
    /** Fails if the tables aren't where Better Auth will look for them. */
    async ready(): Promise<void> {
      await pool.query('SELECT 1 FROM "user", "session", "account", "verification", "twoFactor" LIMIT 1');
    },

    async who(from: Caller): Promise<{ person: Person; cookies: Cookies } | undefined> {
      if (!from.cookie) return undefined;
      const { data, cookies } = await call(from, "GET", "/get-session");
      const user = data?.["user"] as { id: string; name: string; email: string; twoFactorEnabled?: boolean } | undefined;
      return user && { person: { id: user.id, name: user.name, email: user.email, secondFactor: user.twoFactorEnabled === true }, cookies };
    },

    /** `codeNeeded`: the password was right, and there is no session yet. */
    async signIn(from: Caller, email: string, password: string): Promise<{ codeNeeded: boolean; cookies: Cookies }> {
      const { data, cookies } = await call(from, "POST", "/sign-in/email", { email, password });
      return { codeNeeded: data?.["twoFactorRedirect"] === true, cookies };
    },
    /** The app's code, or one of the backup codes, which then is used up. */
    async finishSignIn(from: Caller, code: string): Promise<{ userId: string; cookies: Cookies }> {
      const { data, cookies } = await checkCode(from, code);
      return { userId: (data!["user"] as { id: string }).id, cookies };
    },
    /** For somebody signed in who is about to do something that can't be undone. */
    async checkPassword(from: Caller, password: string): Promise<void> {
      try {
        // Not one of its web routes: it only answers a call from inside the server.
        await auth.api.verifyPassword({ body: { password }, headers: new Headers({ cookie: from.cookie ?? "" }) });
      } catch (err) {
        const { statusCode, body } = err as { statusCode?: number; body?: { code?: string } };
        if (statusCode === undefined) throw err;
        throw refusal(statusCode, body?.code ?? "");
      }
    },
    signOut: async (from: Caller): Promise<Cookies> => (await call(from, "POST", "/sign-out", {})).cookies,
    async signOutEverywhere(from: Caller, person: Person): Promise<Cookies> {
      await endPending(person.id);
      await endSessions(person.id);
      return (await call(from, "POST", "/sign-out", {})).cookies;
    },

    async askForReset(from: Caller, email: string): Promise<void> {
      await call(from, "POST", "/request-password-reset", { email });
    },
    async resetPassword(from: Caller, token: string, newPassword: string): Promise<void> {
      await call(from, "POST", "/reset-password", { token, newPassword });
    },
    /** Ends every other session. */
    async changePassword(from: Caller, person: Person, currentPassword: string, newPassword: string): Promise<Cookies> {
      const { cookies } = await call(from, "POST", "/change-password", { currentPassword, newPassword, revokeOtherSessions: true });
      await endPending(person.id);
      sendLater(passwordChangedMail(person.email));
      return cookies;
    },

    /** The address for the QR code, and backup codes. Not in force until a first code has been entered. */
    async startSecondFactor(from: Caller, password: string): Promise<{ uri: string; backupCodes: string[] }> {
      const { data } = await call(from, "POST", "/two-factor/enable", { password, method: "totp" });
      return { uri: data!["totpURI"] as string, backupCodes: data!["backupCodes"] as string[] };
    },
    async confirmSecondFactor(from: Caller, person: Person, code: string): Promise<Cookies> {
      const { cookies } = await call(from, "POST", "/two-factor/verify-totp", { code });
      // Sessions from before were opened with the password alone. This one has just been replaced by a new one.
      await endPending(person.id);
      await endSessions(person.id, sessionToken(cookies));
      return cookies;
    },
    /** For a new phone. With the code too: an open computer and a known password aren't enough. */
    async removeSecondFactor(from: Caller, password: string, code: string): Promise<Cookies> {
      await checkCode(from, code);
      return (await call(from, "POST", "/two-factor/disable", { password })).cookies;
    },
    async newBackupCodes(from: Caller, password: string): Promise<string[]> {
      return (await call(from, "POST", "/two-factor/generate-backup-codes", { password })).data!["backupCodes"] as string[];
    },

    idOf,
    hasAccount: async (email: string): Promise<boolean> => (await idOf(email)) !== undefined,
    /**
     * For somebody who has lost their phone and their backup codes, once the operator is sure who is asking. Their
     * password stays. They are signed out everywhere, and as an owner or admin have to set up a new one first.
     */
    async loseSecondFactor(userId: string): Promise<void> {
      await pool.query({ text: 'DELETE FROM katodoc_auth."twoFactor" WHERE "userId" = $1', values: [userId] });
      await pool.query({ text: 'UPDATE katodoc_auth."user" SET "twoFactorEnabled" = false, "updatedAt" = now() WHERE "id" = $1', values: [userId] });
      await endPending(userId);
      await endSessions(userId);
    },
    /** For somebody who has shown that they read this address's email. Undefined if it has an account by now. */
    async createPerson({ email, name, password }: { email: string; name: string; password: string }): Promise<{ id: string; email: string } | undefined> {
      const id = randomUUID();
      const { rows } = await pool.query({
        // One statement: a person without a password, or the other way round, can't be left behind.
        text: `WITH person AS (
            INSERT INTO katodoc_auth."user" ("id", "name", "email", "emailVerified") VALUES ($1, $2, $3, true) ON CONFLICT ("email") DO NOTHING RETURNING "id"
          ) INSERT INTO katodoc_auth."account" ("id", "accountId", "providerId", "userId", "password", "updatedAt")
            SELECT $4, "id", 'credential', "id", $5, now() FROM person RETURNING "id"`,
        values: [id, name, email, randomUUID(), await hashPassword(password)],
      });
      return rows.length ? { id, email } : undefined;
    },

    /** Better Auth removes expired rows only when it comes across them. */
    async removeExpired(): Promise<void> {
      await pool.query('DELETE FROM katodoc_auth."session" WHERE "expiresAt" < now()');
      await pool.query('DELETE FROM katodoc_auth."verification" WHERE "expiresAt" < now()');
    },
    close: () => pool.end(),
  };
}

/** The token in the session cookie: `<token>.<signature>`, encoded. */
function sessionToken(cookies: Cookies): string {
  const value = cookies.map((c) => /^(?:__Host-)?katodoc\.session_token=([^;]+)/.exec(c)?.[1]).findLast(Boolean);
  const token = value && decodeURIComponent(value).split(".")[0];
  if (!token) throw new Error("No new session after the second factor was confirmed.");
  return token;
}

/** Better Auth's codes in our words. What isn't listed is a fault here, not something the person did. */
function refusal(status: number, code: string): Error {
  const known: Record<string, [number, string, string]> = {
    INVALID_EMAIL_OR_PASSWORD: [401, "SIGN_IN_FAILED", "The email address or the password is wrong."],
    INVALID_PASSWORD: [403, "WRONG_PASSWORD", "The password is wrong."],
    PASSWORD_TOO_SHORT: [400, "INPUT", `A password needs at least ${PASSWORD.min} characters.`],
    PASSWORD_TOO_LONG: [400, "INPUT", `A password can have at most ${PASSWORD.max} characters.`],
    INVALID_TOKEN: [400, "LINK_EXPIRED", "This link can't be used any more. Ask for a new one."],
    INVALID_CODE: [403, "WRONG_CODE", "The code is wrong. Use the newest one the app shows."],
    INVALID_BACKUP_CODE: [403, "WRONG_CODE", "The code is wrong, or it was used before."],
    INVALID_TWO_FACTOR_COOKIE: [401, "SIGN_IN_AGAIN", "Sign in with your password again."],
    TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: [401, "SIGN_IN_AGAIN", "Too many wrong codes. Sign in with your password again."],
    ACCOUNT_TEMPORARILY_LOCKED: [429, "TOO_MANY_ATTEMPTS", "Too many wrong codes. Try again in 15 min."],
    TOTP_ALREADY_ENABLED: [409, "CONFLICT", "The second factor is already on. Remove it first."],
    TOTP_NOT_ENABLED: [409, "CONFLICT", "Start setting up the second factor first."],
    BACKUP_CODES_NOT_ENABLED: [409, "CONFLICT", "The second factor isn't on."],
    TWO_FACTOR_NOT_ENABLED: [409, "CONFLICT", "The second factor isn't on."],
    UNAUTHORIZED: [401, "UNAUTHORIZED", "Sign in first."],
  };
  const answer = known[code];
  return answer ? new HttpError(...answer) : new Error(`Better Auth refused with ${status} ${code || "and no code"}`);
}
