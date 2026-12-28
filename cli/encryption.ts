/**
 * Encrypt what the app stores, or go back to ordinary files.
 *   npm run encryption -- new-key [file]     make a master key (default ~/.katodoc/master.key)
 *   npm run encryption -- on                 show what would be encrypted
 *   npm run encryption -- on --delete-originals     encrypt it, and delete the unencrypted files
 *   npm run encryption -- check              open every encrypted file, e.g. after restoring a backup
 *   npm run encryption -- change-key <file>  switch to another master key; files stay as they are
 *   npm run encryption -- off --delete-encrypted    go back to ordinary files
 * All but new-key need MASTER_KEY_FILE in .env and one organisation, and all but check need the app stopped. No key is ever printed.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type AppConfig, loadConfig, tenancy } from "../src/config";
import { createDataKeys, rewrapDataKeys } from "../src/crypto/dataKeys";
import { createMasterKeyFile, fileKeyProvider } from "../src/crypto/keyProvider";
import { AppError } from "../src/errors";
import { anyEncrypted, convert, retireDataKeys, type StoredFile, storedFiles } from "../src/storage/convert";
import { assertKeyIsApart, openStorage } from "../src/storage/storage";
import { singleConfig } from "./single";

const [command, ...rest] = process.argv.slice(2);
const file = rest.find((a) => !a.startsWith("--"));

const BACKUP = "Keep a copy of the key file somewhere safe and apart from the data and its backups, e.g. in a password manager.\nWithout it the documents, the register and the saved records can't be opened again, by anyone.";

const count = (files: StoredFile[]) => {
  const n = new Map<string, number>();
  for (const f of files) n.set(f.area, (n.get(f.area) ?? 0) + 1);
  return [...n].map(([area, k]) => `  ${area.replaceAll("-", " ")}: ${k}`).join("\n");
};
const names = (files: StoredFile[]) => files.map((f) => `  ${f.area}/${f.name}`).join("\n");

function settings(): AppConfig {
  const config = singleConfig();
  if (!config.encryption.masterKeyFile) throw new AppError("CONFIG", "Set MASTER_KEY_FILE in .env first. To make a key: npm run encryption -- new-key");
  assertKeyIsApart(config, config.encryption.masterKeyFile);
  return config;
}

/** Files must not change while they are converted. */
async function assertStopped() {
  const port = process.env["API_PORT"] || "8080";
  const running = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) }).then(
    async (r) => ["ok", "degraded"].includes(((await r.json()) as { status?: string }).status ?? ""),
    () => false,
  ).catch(() => false);
  if (running) throw new AppError("CONFLICT", `The app is running on port ${port}. Stop it first, then run this again.`);
}

async function newKey() {
  const path = resolve(file ?? join(homedir(), ".katodoc", "master.key"));
  let config: AppConfig | undefined;
  try {
    config = loadConfig();
  } catch {
    // The app isn't set up yet; the place of the key is checked again when it starts.
  }
  if (config) assertKeyIsApart(config, path);
  await createMasterKeyFile(path);
  console.log(`Made a master key: ${path}\n\n${BACKUP}\n\nNext, add this line to .env:\n  MASTER_KEY_FILE=${path}${tenancy() === "multi" ? "" : "\nand run: npm run encryption -- on"}`);
}

async function on() {
  const config = settings();
  const plain = openStorage(config, false);
  const samples = resolve(import.meta.dirname, "../data/docs");
  if (resolve(config.docsDir) === samples) throw new AppError("INPUT", "The app is using the sample documents that belong to the program. For a folder of your own: npm run setup:own");
  const files = await storedFiles(plain);
  if (files.length) console.log(`Not encrypted now:\n${count(files)}`);
  if (files.length && !rest.includes("--delete-originals")) {
    console.log(
      `\nNothing was changed. Each file will be encrypted, read back and compared; then the unencrypted ones are deleted,\nthe documents in ${config.docsDir} too. After that, documents are added and removed on the page.\nIf other programs or people use that folder, keep a copy elsewhere first.\n\nTo go ahead: npm run encryption -- on --delete-originals`,
    );
    return;
  }
  await assertStopped();
  const { masterKeyFile, keysPath, orgId } = config.encryption;
  if (!existsSync(keysPath)) {
    // New keys would not open them, and would hide that the old ones are missing.
    if (await anyEncrypted(config)) throw new AppError("CONFIG", `There are encrypted files here, but their data keys are missing. Put ${keysPath} back from the backup.`);
    await createDataKeys(keysPath, orgId, await fileKeyProvider(masterKeyFile!));
  }
  const encrypted = openStorage(config, true);
  await encrypted.ready();
  const { done, conflicts } = await convert(plain, encrypted);
  console.log(`\nEncryption is on. ${done.length} files encrypted, their unencrypted originals deleted.\nThe data keys are in ${keysPath}: they belong in the backup, together with the data.\n${BACKUP}`);
  if (done.length) console.log("Earlier backups, and the free space of the disk, can still hold the unencrypted files.");
  if (conflicts.length) {
    console.error(`\nLeft unencrypted, because an encrypted file with the same name and other content is there already:\n${names(conflicts)}\nUpload the newer one on the page, or move it away.`);
    process.exitCode = 1;
  }
}

async function off() {
  const config = settings();
  if (!rest.includes("--delete-encrypted")) throw new AppError("INPUT", "This writes every file unencrypted again. To go ahead: npm run encryption -- off --delete-encrypted");
  await assertStopped();
  const encrypted = openStorage(config, true);
  await encrypted.ready();
  const { done, conflicts } = await convert(encrypted, openStorage(config, false));
  if (conflicts.length) {
    console.error(`${done.length} files written unencrypted. These are still encrypted, because an ordinary file with the same name and other content is there:\n${names(conflicts)}\nMove those away and run this again.`);
    process.exitCode = 1;
    return;
  }
  const kept = await retireDataKeys(config);
  if (!kept) {
    console.error(`${done.length} files written unencrypted, but some encrypted files are left that belong to no list. The keys stay where they are.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Encryption is off. ${done.length} files are ordinary files again.\nRemove MASTER_KEY_FILE from .env. Keep the master key and ${kept} as long as you keep encrypted backups.`);
}

async function check() {
  const config = settings();
  const storage = openStorage(config, true);
  await storage.ready();
  const files = await storedFiles(storage);
  let bad = 0;
  for (const f of files) {
    await storage.folder(f.area).read(f.name).catch((err) => {
      bad += 1;
      console.error(`${f.area}/${f.name}: ${(err as Error).message}`);
    });
  }
  const left = await storedFiles(openStorage(config, false));
  console.log(`${files.length - bad} of ${files.length} encrypted files open.${files.length ? `\n${count(files)}` : ""}`);
  if (left.length) console.error(`Not encrypted, and not used by the app:\n${names(left)}\nTo encrypt them: npm run encryption -- on`);
  if (bad || left.length) process.exitCode = 1;
}

async function changeKey() {
  if (!file) throw new AppError("INPUT", "Give the file with the new key: npm run encryption -- change-key <file>. To make one: npm run encryption -- new-key <file>");
  const config = settings();
  const to = resolve(file);
  assertKeyIsApart(config, to);
  await assertStopped();
  const { masterKeyFile, keysPath, orgId } = config.encryption;
  await rewrapDataKeys(keysPath, orgId, await fileKeyProvider(masterKeyFile!), await fileKeyProvider(to));
  console.log(`The files now need the key in ${to}. Set it in .env before starting the app:\n  MASTER_KEY_FILE=${to}\n\n${BACKUP}\nKeep the old key as long as you keep backups made with it.`);
}

const commands: Record<string, () => Promise<void>> = { "new-key": newKey, on, off, check, "change-key": changeKey };
const run = commands[command ?? ""];
if (!run) {
  console.error("usage: npm run encryption -- new-key [file] | on [--delete-originals] | check | change-key <file> | off --delete-encrypted");
  process.exit(2);
}
try {
  await run();
} catch (err) {
  if (!(err instanceof AppError)) throw err;
  console.error(err.message);
  process.exitCode = 1;
}
