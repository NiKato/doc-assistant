/**
 * The data keys of one organisation: random, and stored only wrapped by the master key. In a single install they are in
 * a file, which may sit beside the data and belongs in its backup; with several organisations they are in the database
 * (src/tenancy/orgKeys.ts). Files say which version of the key they were written with.
 */
import { randomBytes } from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { AppError } from "../errors";
import { writePrivate } from "../privateFiles";
import type { KeyProvider } from "./keyProvider";

export interface DataKey {
  version: number;
  key: Buffer;
}

export interface DataKeys {
  /** For new files. */
  current: DataKey;
  /** The oldest: names on disk are made with it, so they stay the same when a version is added. */
  first: DataKey;
  get(version: number): Buffer | undefined;
}

const KeysFile = z.object({
  format: z.literal(1),
  org: z.string(),
  masterKey: z.object({ kind: z.string(), id: z.string() }),
  keys: z.array(z.object({ version: z.number().int().positive(), createdAt: z.string(), wrapped: z.string() })).min(1),
});
type KeysFile = z.infer<typeof KeysFile>;

const context = (org: string, version: number) => ["katodoc data key", 1, org, version] as const;

export interface WrappedKey {
  version: number;
  wrapped: string;
}

/** `where` they were found, to say what has to come back from the backup if they don't open. */
async function unwrapAll(org: string, masterKeyId: string, keys: WrappedKey[], where: string, master: KeyProvider): Promise<DataKey[]> {
  if (masterKeyId !== master.id) throw new AppError("CONFIG", `This is not the master key the files were encrypted with: they need key ${masterKeyId}, this one is ${master.id}.`);
  try {
    return await Promise.all(keys.map(async ({ version, wrapped }) => ({ version, key: await master.unwrap(wrapped, context(org, version)) })));
  } catch (err) {
    throw new AppError("CONFIG", `The data keys in ${where} can't be opened. Put ${where} back from the backup.`, { cause: err });
  }
}

/** An organisation's keys, ready to use. */
export async function openDataKeys(...args: Parameters<typeof unwrapAll>): Promise<DataKeys> {
  const keys = (await unwrapAll(...args)).sort((a, b) => a.version - b.version);
  return { first: keys[0]!, current: keys.at(-1)!, get: (version) => keys.find((k) => k.version === version)?.key };
}

/** A new random key, which nobody sees unwrapped. */
export const newDataKey = (org: string, version: number, master: KeyProvider): Promise<string> => master.wrap(randomBytes(32), context(org, version));

async function readKeysFile(path: string, org: string): Promise<KeysFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    throw new AppError("CONFIG", `MASTER_KEY_FILE is set, but there are no data keys at ${path}. To encrypt what is stored here: npm run encryption -- on. If it was encrypted before, put ${path} back from the backup.`);
  }
  const parsed = KeysFile.safeParse(
    (() => {
      try {
        return JSON.parse(text);
      } catch {
        return undefined;
      }
    })(),
  );
  if (!parsed.success || parsed.data.org !== org) throw new AppError("CONFIG", `${path} is damaged or belongs to another organisation. Put it back from the backup.`);
  return parsed.data;
}

export async function loadDataKeys(path: string, org: string, master: KeyProvider): Promise<DataKeys> {
  const file = await readKeysFile(path, org);
  return openDataKeys(org, file.masterKey.id, file.keys, path, master);
}

/** A new organisation's first key. Never replaces a file: without the old one, everything written with it is lost. */
export async function createDataKeys(path: string, org: string, master: KeyProvider): Promise<void> {
  const wrapped = await newDataKey(org, 1, master);
  const file: KeysFile = { format: 1, org, masterKey: { kind: master.kind, id: master.id }, keys: [{ version: 1, createdAt: new Date().toISOString(), wrapped }] };
  // Written in full first, then given its name: a second process sees no file or a whole one.
  const draft = `${path}.${randomBytes(6).toString("hex")}`;
  await writePrivate(draft, `${JSON.stringify(file, null, 2)}\n`);
  try {
    await link(draft, path).catch(async (err: NodeJS.ErrnoException) => {
      if (err.code === "EEXIST") throw err;
      await writeFile(path, await readFile(draft), { mode: 0o600, flag: "wx" }); // a disk without hard links
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new AppError("CONFLICT", `${path} exists already.`);
    throw err;
  } finally {
    await rm(draft, { force: true });
  }
}

/** Change the master key: the data keys are wrapped again, the files stay as they are. */
export async function rewrapDataKeys(path: string, org: string, from: KeyProvider, to: KeyProvider): Promise<void> {
  const file = await readKeysFile(path, org);
  const keys = await unwrapAll(org, file.masterKey.id, file.keys, path, from);
  const wrapped = await Promise.all(keys.map(({ version, key }) => to.wrap(key, context(org, version))));
  const next: KeysFile = { ...file, masterKey: { kind: to.kind, id: to.id }, keys: file.keys.map((k, i) => ({ ...k, wrapped: wrapped[i]! })) };
  await unwrapAll(org, next.masterKey.id, next.keys, path, to); // before the old one is replaced
  await writePrivate(path, `${JSON.stringify(next, null, 2)}\n`);
}
