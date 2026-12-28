/**
 * Turning encryption on or off for files that are already there. Every file is copied and read back before any
 * original is removed, so it can be stopped at any point and started again.
 */
import { readdir, rename, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig } from "../config";
import { RECORD_FILE } from "../extraction/records";
import { sourceTypeFor } from "../ingest/loaders";
import { REPORT_FILE } from "../ingest/reports";
import { ARCHIVE_DIR, ARCHIVE_MANIFEST } from "../library/library";
import { AUDIT_FILE } from "../observability/audit";
import { BACKUP_FILE } from "../register/register";
import { isEncryptedName } from "./encryptedFolder";
import { type Folder, PlainFolder } from "./folder";
import { type Area, areasOf, type Storage } from "./storage";

interface Kind {
  area: Area;
  log?: true;
  /** The app's files in this folder. Anything else in it isn't ours to touch. */
  mine: (name: string) => boolean;
}

const hidden = (name: string) => name.split("/").some((part) => part.startsWith("."));

function kindsOf(storage: Storage): Kind[] {
  const only = (file: string) => (name: string) => name === file;
  return [
    {
      area: "documents",
      mine: (n) => n === `${ARCHIVE_DIR}/${ARCHIVE_MANIFEST}` || (sourceTypeFor(n) !== undefined && !hidden(n.startsWith(`${ARCHIVE_DIR}/`) ? n.slice(ARCHIVE_DIR.length + 1) : n)),
    },
    { area: "index", mine: only(storage.index.name) },
    { area: "register", mine: only(storage.register.name) },
    { area: "register-backups", mine: (n) => BACKUP_FILE.test(n) },
    { area: "records", mine: (n) => RECORD_FILE.test(n) },
    { area: "traces", log: true, mine: only(storage.traces.name) },
    { area: "indexing-reports", mine: (n) => REPORT_FILE.test(n) },
    { area: "audit", log: true, mine: (n) => AUDIT_FILE.test(n) },
    { area: "reports", mine: (n) => /^\d{4}-\d{2}-\d{2}(_\d{4}-\d{2}-\d{2})?\.(md|json)$/.test(n) },
  ];
}

export interface StoredFile {
  area: Area;
  name: string;
}

/** The app's files in a storage. */
export async function storedFiles(storage: Storage): Promise<StoredFile[]> {
  const out: StoredFile[] = [];
  for (const { area, mine } of kindsOf(storage)) {
    const names = await storage.folder(area).list({ deep: area === "documents", strict: true });
    out.push(...names.filter(mine).sort().map((name) => ({ area, name })));
  }
  return out;
}

export interface Conversion {
  done: StoredFile[];
  /** Already there with other content. Neither was touched. */
  conflicts: StoredFile[];
}

const same = async (a: Folder, b: Folder, name: string, log: boolean) =>
  log ? (await a.readLines(name)).join("\n") === (await b.readLines(name)).join("\n") : (await a.read(name)).equals(await b.read(name));

export async function convert(from: Storage, to: Storage): Promise<Conversion> {
  const logs = new Set(kindsOf(from).filter((k) => k.log).map((k) => k.area));
  const done: StoredFile[] = [];
  const conflicts: StoredFile[] = [];
  for (const file of await storedFiles(from)) {
    const [source, target, log] = [from.folder(file.area), to.folder(file.area), logs.has(file.area)];
    if (!(await target.has(file.name))) {
      if (log) await target.writeLines(file.name, await source.readLines(file.name));
      else await target.write(file.name, await source.read(file.name));
      if (!(await same(source, target, file.name, log))) throw new Error(`${file.area}/${file.name} doesn't read back the same. Nothing was removed.`);
    } else if (!(await same(source, target, file.name, log))) {
      conflicts.push(file);
      continue;
    }
    done.push(file);
  }
  for (const { area, name } of done) await from.folder(area).remove(name);
  if (!from.encrypted) await tidy(from);
  return { done, conflicts };
}

/** What plain files leave behind: empty folders, whose names can say a lot, and drafts of a write that a crash cut off. */
async function tidy(plain: Storage) {
  for (const { area, mine } of kindsOf(plain)) {
    const folder = plain.folder(area);
    for (const name of await folder.list({ deep: area === "documents" })) {
      const draft = /^(.*\/)?\.([^/]+)\.tmp$/.exec(name);
      if (draft && mine(`${draft[1] ?? ""}${draft[2]}`)) await folder.remove(name);
    }
  }
  const documents = plain.folder("documents").dir;
  const below = await readdir(documents, { withFileTypes: true, recursive: true }).catch(() => []);
  // The deepest first. A folder with anything in it stays: rmdir refuses.
  const folders = below.filter((e) => e.isDirectory()).map((e) => join(e.parentPath, e.name)).sort((a, b) => b.length - a.length);
  for (const f of folders) await rmdir(f).catch(() => undefined);
}

/** Encrypted files of any kind, also ones that can't be opened with the keys at hand. */
export async function anyEncrypted(config: AppConfig): Promise<boolean> {
  for (const dir of new Set(Object.values(areasOf(config)))) {
    if ((await new PlainFolder(dir).list()).some(isEncryptedName)) return true;
  }
  return false;
}

/** With no encrypted file left, the data keys open nothing. They are kept under another name, for backups made before. */
export async function retireDataKeys(config: AppConfig): Promise<string | undefined> {
  if (await anyEncrypted(config)) return undefined;
  const kept = config.encryption.keysPath.replace(/\.json$/, `.unused-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await rename(config.encryption.keysPath, kept);
  return kept;
}
