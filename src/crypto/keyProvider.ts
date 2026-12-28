/**
 * Where the master key lives. It only wraps and unwraps data keys and never touches a document, so a key service
 * (KMS) that doesn't hand its key out can take the place of the file.
 */
import { hkdfSync, randomBytes } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AppError } from "../errors";
import { type Context, open, seal } from "./envelope";

export interface KeyProvider {
  readonly kind: string;
  /** Tells master keys apart without saying anything about the key. */
  readonly id: string;
  wrap(dataKey: Buffer, context: Context): Promise<string>;
  unwrap(wrapped: string, context: Context): Promise<Buffer>;
}

const PREFIX = "katodoc-master-key-v1:";

/** Refuses to replace a file: it could be the only copy of a key that is in use. */
export async function createMasterKeyFile(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, `${PREFIX}${randomBytes(32).toString("base64url")}\n`, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new AppError("CONFIG", `${path} exists already and was left as it is.`);
    throw err;
  }
}

export async function fileKeyProvider(path: string): Promise<KeyProvider> {
  let text: string;
  try {
    // Windows has no such permissions to check.
    if (process.platform !== "win32" && (await stat(path)).mode & 0o077) {
      throw new AppError("CONFIG", `Other accounts on this computer can read the master key. Close the file first: chmod 600 "${path}"`);
    }
    text = await readFile(path, "utf8");
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("CONFIG", `The master key can't be read (${path}). Without it the stored files can't be opened: put the file back from its backup.`, { cause: err });
  }
  const line = text.trim();
  const master = line.startsWith(PREFIX) ? Buffer.from(line.slice(PREFIX.length), "base64url") : Buffer.alloc(0);
  if (master.length !== 32) throw new AppError("CONFIG", `${path} is not a master key file.`);
  const derive = (purpose: string, length: number) => Buffer.from(hkdfSync("sha256", master, "", `katodoc master ${purpose} v1`, length));
  const wrapping = derive("wrap", 32);
  return {
    kind: "file",
    id: derive("id", 8).toString("hex"),
    wrap: async (dataKey, context) => seal(wrapping, context, dataKey).toString("base64"),
    unwrap: async (wrapped, context) => open(wrapping, context, Buffer.from(wrapped, "base64")),
  };
}
