/** One workspace's files: which folder each kind of file is in, and whether they are encrypted. */
import { existsSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { AppConfig } from "../config";
import { type DataKeys, loadDataKeys } from "../crypto/dataKeys";
import { fileKeyProvider } from "../crypto/keyProvider";
import { AppError } from "../errors";
import { EncryptedFolder } from "./encryptedFolder";
import { type FileRef, type Folder, PlainFolder } from "./folder";

/** Everything the app stores that holds document text or says what is in the documents. */
export const areasOf = (config: AppConfig) => ({
  documents: config.docsDir,
  index: dirname(config.indexPath),
  register: dirname(config.registerPath),
  "register-backups": join(dirname(config.registerPath), "register-backups"),
  records: config.records.dir,
  traces: dirname(config.traceLogPath),
  "indexing-reports": config.ingestReportDir,
  audit: config.audit.dir,
  reports: config.report.dir,
});
export type Area = keyof ReturnType<typeof areasOf>;

export interface Storage {
  readonly encrypted: boolean;
  folder(area: Area): Folder;
  readonly index: FileRef;
  readonly register: FileRef;
  readonly traces: FileRef;
  /** Fails if the files can't be opened with these settings. Call it before anything is served or written. */
  ready(): Promise<void>;
}

type EncryptionSettings = AppConfig["encryption"];

async function keysFor({ masterKeyFile, keysPath, orgId }: EncryptionSettings): Promise<DataKeys> {
  return loadDataKeys(keysPath, orgId, await fileKeyProvider(masterKeyFile!));
}

/** A key beside the data it opens protects nothing: whoever takes the folder or its backup has both. */
export function assertKeyIsApart(config: AppConfig, keyFile: string): void {
  assertKeyIsOutside(Object.values(areasOf(config)), keyFile);
}

export function assertKeyIsOutside(dirs: string[], keyFile: string): void {
  const inside = dirs.find((dir) => {
    const way = relative(resolve(dir), resolve(keyFile));
    return way !== ".." && !way.startsWith(`..${sep}`) && resolve(way) !== way;
  });
  if (inside) throw new AppError("CONFIG", `The master key must not be in a folder with the data it protects (${inside}). Keep it elsewhere, for example in ~/.katodoc/.`);
}

/**
 * `encrypt`: for the commands that turn encryption on and off; everything else follows the settings.
 * `dataKeys`: where the keys come from, if not from the file beside the data.
 */
export function openStorage(config: AppConfig, encrypt = config.encryption.masterKeyFile !== undefined, dataKeys = () => keysFor(config.encryption)): Storage {
  const { masterKeyFile, keysPath, orgId, workspaceId } = config.encryption;
  if (masterKeyFile === undefined && existsSync(keysPath)) {
    // Going on would look like an empty app, and new files would be written unencrypted beside the others.
    throw new AppError("CONFIG", `The files here are encrypted (${keysPath}). Set MASTER_KEY_FILE to the file with their master key.`);
  }
  let loading: Promise<DataKeys> | undefined;
  const keys = () =>
    (loading ??= dataKeys().catch((err) => {
      loading = undefined; // the file may be put back while the app runs
      throw err;
    }));
  const dirs = areasOf(config);
  const folders = new Map<Area, Folder>();
  const folder = (area: Area) => {
    let f = folders.get(area);
    if (!f) folders.set(area, (f = encrypt ? new EncryptedFolder(dirs[area], area, { orgId, workspaceId }, keys) : new PlainFolder(dirs[area])));
    return f;
  };
  return {
    encrypted: encrypt,
    folder,
    index: { folder: folder("index"), name: basename(config.indexPath) },
    register: { folder: folder("register"), name: basename(config.registerPath) },
    traces: { folder: folder("traces"), name: basename(config.traceLogPath) },
    async ready() {
      if (!encrypt) return;
      assertKeyIsApart(config, masterKeyFile!);
      await keys();
    },
  };
}

/** The same settings for work outside the workspace (tests of the model, the demo): ordinary files, wherever they are. */
export const unencrypted = (config: AppConfig): AppConfig => ({ ...config, encryption: { ...config.encryption, masterKeyFile: undefined, keysPath: "" } });
