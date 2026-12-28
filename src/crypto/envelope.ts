/**
 * AES-256-GCM. Every sealed piece gets a key of its own, derived from the data key and 32 random bytes, so no key is
 * ever used twice and the nonce can stay fixed. The context (whose file, which area, which name) is authenticated:
 * a piece moved to another place doesn't open there.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const SALT = 32;
const TAG = 16;
const NONCE = Buffer.alloc(12);

export type Context = readonly (string | number)[];

const pieceKey = (key: Buffer, salt: Buffer) => Buffer.from(hkdfSync("sha256", key, salt, "katodoc piece v1", 32));
const authenticated = (context: Context) => Buffer.from(JSON.stringify(context), "utf8");

/** salt | ciphertext | tag */
export function seal(key: Buffer, context: Context, plain: Buffer): Buffer {
  const salt = randomBytes(SALT);
  const cipher = createCipheriv("aes-256-gcm", pieceKey(key, salt), NONCE, { authTagLength: TAG });
  cipher.setAAD(authenticated(context));
  return Buffer.concat([salt, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/** Throws if the key or the context is another one, or if a single bit was changed. */
export function open(key: Buffer, context: Context, sealed: Buffer): Buffer {
  if (sealed.length < SALT + TAG) throw new Error("too short");
  const decipher = createDecipheriv("aes-256-gcm", pieceKey(key, sealed.subarray(0, SALT)), NONCE, { authTagLength: TAG });
  decipher.setAAD(authenticated(context));
  decipher.setAuthTag(sealed.subarray(-TAG));
  return Buffer.concat([decipher.update(sealed.subarray(SALT, -TAG)), decipher.final()]);
}
