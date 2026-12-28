/**
 * Links to an original file. A link holds the workspace, the document, its version, the person and when it ends, sealed
 * with a key that only this process has: nobody can make, read or change one, and a restart ends them all. It is no
 * pass by itself: the same person has to be signed in, and may still read the document at that moment.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { TenantContext } from "../src/tenancy/context";

export const LINK_SECONDS = 60;

export interface LinkTarget {
  source: string;
  sha256: string;
}

const key = randomBytes(32);

export function sealLink(who: TenantContext, target: LinkTarget): { token: string; expiresAt: string } {
  const ends = Date.now() + LINK_SECONDS * 1000;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const sealed = Buffer.concat([cipher.update(JSON.stringify([who.orgId, who.workspaceId, who.userId, target.source, target.sha256, ends])), cipher.final()]);
  return { token: Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url"), expiresAt: new Date(ends).toISOString() };
}

/** Undefined if it was changed, has ended, or was made for somebody else or another workspace. */
export function openLink(who: TenantContext, token: string): LinkTarget | undefined {
  const raw = Buffer.from(token, "base64url");
  if (raw.length < 29) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12), { authTagLength: 16 }).setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    const [orgId, workspaceId, userId, source, sha256, ends] = JSON.parse(text) as [string, string, string, string, string, number];
    if (orgId !== who.orgId || workspaceId !== who.workspaceId || userId !== who.userId || Date.now() >= ends) return undefined;
    return { source, sha256 };
  } catch {
    return undefined;
  }
}
