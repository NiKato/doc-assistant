/** Invites and password resets by email, over any SMTP service. Short plain text, so there is nothing to hide a link behind. */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import nodemailer from "nodemailer";
import { z } from "zod";
import { AppError } from "../../src/errors";
import { writePrivate } from "../../src/privateFiles";

export interface Mail {
  to: string;
  subject: string;
  text: string;
}
export interface Mailer {
  send(mail: Mail): Promise<void>;
}

export type MailSettings =
  | { from: string; smtp: { host: string; port: number; secure: boolean; requireTLS: boolean; auth?: { user: string; pass: string } } }
  /** Written to this folder instead of sent: for trying it on one's own computer. */
  | { folder: string };

export function mailSettings(env: Record<string, string | undefined>, local: boolean): MailSettings {
  const [raw, folder] = [env["SMTP_URL"]?.trim(), env["MAIL_FOLDER"]?.trim()];
  if (!raw) {
    if (local && folder) return { folder };
    throw new AppError("CONFIG", `Invites and password resets go out by email: set SMTP_URL and MAIL_FROM.${local ? " To try it without an email service, set MAIL_FOLDER to a folder the emails are written to." : ""}`);
  }
  // Never repeats the address: it holds a password.
  const url = URL.parse(raw);
  if (!url || !/^smtps?:$/.test(url.protocol) || !url.hostname || url.search || !/^\/?$/.test(url.pathname)) throw new AppError("CONFIG", "SMTP_URL must look like smtps://user:password@smtp.example.com:465 or smtp://user:password@smtp.example.com:587");
  const from = env["MAIL_FROM"]?.trim();
  if (!z.email().safeParse(from).success) throw new AppError("CONFIG", "MAIL_FROM must be the address emails come from, like katodoc@example.com");
  const secure = url.protocol === "smtps:";
  let auth: { user: string; pass: string } | undefined;
  try {
    if (url.username) auth = { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) };
  } catch {
    throw new AppError("CONFIG", "SMTP_URL: write special characters in the user and password as in web addresses (% is %25).");
  }
  const onThisComputer = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  // smtp:// starts unencrypted and must switch to TLS before the password is sent, or nothing is sent.
  return { from: from!, smtp: { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port) || (secure ? 465 : 587), secure, requireTLS: !secure && !onThisComputer, ...(auth && { auth }) } };
}

export function openMailer(settings: MailSettings): Mailer {
  if ("folder" in settings) {
    return { send: ({ to, subject, text }) => writePrivate(join(settings.folder, `${Date.now()}-${randomUUID().slice(0, 8)}.txt`), `To: ${to}\nSubject: ${subject}\n\n${text}`) };
  }
  // Shorter than the database lets a transaction wait (openOrganization sends inside one).
  const transport = nodemailer.createTransport({ ...settings.smtp, connectionTimeout: 8_000, greetingTimeout: 8_000, socketTimeout: 10_000, disableFileAccess: true, disableUrlAccess: true });
  return {
    async send({ to, subject, text }) {
      await transport.sendMail({ from: { name: "KatoDoc", address: settings.from }, to: { name: "", address: to }, subject, text });
    },
  };
}

/** Names people chose, on one line and without anything that a mail program turns into a link. */
const plain = (name: string) => name.replace(/[\p{C}\p{Z}]+/gu, " ").replace(/[/:@]|\.(?=\p{L}{2})/gu, " ").replace(/ +/g, " ").trim().slice(0, 80);

// The token is after "#": browsers don't send that part to any server, so it is in no log and no Referer.
export const inviteMail = (publicUrl: string, i: { email: string; token: string; expiresAt: Date }, orgName: string): Mail => ({
  to: i.email,
  subject: `Your invite to ${plain(orgName)} on KatoDoc`,
  text: `You are invited to join ${plain(orgName)} on KatoDoc.\n\nOpen this link to accept:\n${publicUrl}/invite#${i.token}\n\nIt works once, for this email address, until ${i.expiresAt.toISOString().slice(0, 10)}.\nIf you didn't expect it, you can ignore this email.\n`,
});

export const resetMail = (publicUrl: string, to: string, token: string): Mail => ({
  to,
  subject: "Set a new KatoDoc password",
  text: `Somebody asked for a new password for this email address on KatoDoc.\n\nOpen this link to set one:\n${publicUrl}/reset#${token}\n\nIt works once, for one hour. If it wasn't you, ignore this email: your password stays as it is.\n`,
});

/** After the fact, so that a person notices if it was somebody else. No link. */
export const passwordChangedMail = (to: string): Mail => ({
  to,
  subject: "Your KatoDoc password was changed",
  text: "Your KatoDoc password was just changed, and you were signed out on every other device.\n\nIf it wasn't you, ask for a new password on the sign-in page now, and tell your organisation's admin.\n",
});

const day = (d: Date) => d.toISOString().slice(0, 10);

/** To every owner, so that none of them can do it unnoticed. No link: whoever wants to stop it signs in as always. */
export const deletionStartedMail = (publicUrl: string, to: string, orgName: string, by: string, deletesAt: Date): Mail => ({
  to,
  subject: `${plain(orgName)} on KatoDoc will be deleted on ${day(deletesAt)}`,
  text: `${plain(by)} has asked KatoDoc to delete ${plain(orgName)}.\n\nNobody can open it any more. On ${day(deletesAt)} its documents, questions, records, members and logs are deleted for good.\n\nUntil then every owner can stop this: sign in at ${publicUrl} and keep the organisation.\nIf nobody of you wanted this, stop it and change your passwords.\n`,
});

export const deletedMail = (to: string, r: { orgId: string; requestedAt: Date; deletedAt: Date; workspaces: number; documents: number; members: number; logEntries: number }): Mail => ({
  to,
  subject: "Your organisation on KatoDoc was deleted",
  text: `This is the receipt. Keep it: KatoDoc only keeps the same numbers, and no name.\n\nOrganisation: ${r.orgId}\nAsked for: ${r.requestedAt.toISOString()}\nDeleted: ${r.deletedAt.toISOString()}\nWorkspaces: ${r.workspaces}\nDocuments: ${r.documents}\nMembers: ${r.members}\nEntries in the security log: ${r.logEntries}\n\nBackups made before that day still hold a copy until they are replaced. If a cloud model was used, its provider keeps what it was sent for as long as its own terms say.\n`,
});

export const secondFactorLostMail = (to: string): Mail => ({
  to,
  subject: "The second factor of your KatoDoc account was removed",
  text: "Whoever runs KatoDoc has removed the second factor of your account, because somebody said that the phone and the backup codes were lost. You are signed out everywhere, and your password is the same.\n\nIf it wasn't you, tell them and your organisation's admin now.\n",
});
