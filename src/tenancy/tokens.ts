/** Secrets handed to a person or program once. The database only ever gets the hash: whoever reads it can't use it. */
import { createHash, randomBytes } from "node:crypto";

export const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest();

/** 256 random bits, so a plain hash is enough: there is nothing to guess. */
export function newToken(prefix = ""): { token: string; hash: Buffer } {
  const token = prefix + randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}
