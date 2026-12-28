/**
 * Where the app keeps its files. Everything that holds document text goes through a Folder, so whether it is encrypted
 * is decided in one place (storage.ts) and no module can forget it. Names are relative, with forward slashes.
 */
import { access, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { appendPrivate, writePrivate } from "../privateFiles";

export interface Folder {
  /** The folder on disk. */
  readonly dir: string;
  readonly encrypted: boolean;
  /** Fails with code ENOENT if there is no such file. */
  read(name: string): Promise<Buffer>;
  /** The lines of a log, without empty ones. */
  readLines(name: string): Promise<string[]>;
  /** Replaces the file in one step. `keepMode`: a file others were given access to keeps its permissions. */
  write(name: string, content: string | Buffer, opts?: { keepMode?: boolean }): Promise<void>;
  /** Replaces a log in one step; it can be appended to afterwards. */
  writeLines(name: string, lines: string[]): Promise<void>;
  append(name: string, line: string): Promise<void>;
  has(name: string): Promise<boolean>;
  /** Names in the folder, or in the folders below it too. None if there is no folder yet. */
  list(opts?: ListOptions): Promise<string[]>;
  move(from: string, to: string): Promise<void>;
  remove(name: string): Promise<void>;
  /** The file on disk, for messages and for watching it. */
  pathOf(name: string): Promise<string>;
}

export interface ListOptions {
  deep?: boolean;
  /** Fail on a file whose name can't be read, instead of logging it and going on without it. */
  strict?: boolean;
}

export interface FileRef {
  folder: Folder;
  name: string;
}

const lines = (text: string) => text.split("\n").filter((l) => l.trim());

/** Ordinary files, as people see them in the Finder. */
export class PlainFolder implements Folder {
  readonly encrypted = false;
  constructor(readonly dir: string) {}

  private at(name: string) {
    return join(this.dir, name);
  }
  read(name: string) {
    return readFile(this.at(name));
  }
  async readLines(name: string) {
    return lines(await readFile(this.at(name), "utf8"));
  }
  async write(name: string, content: string | Buffer, opts: { keepMode?: boolean } = {}) {
    const mode = opts.keepMode ? await stat(this.at(name)).then((s) => s.mode & 0o777, () => undefined) : undefined;
    await writePrivate(this.at(name), content, mode);
  }
  writeLines(name: string, all: string[]) {
    return writePrivate(this.at(name), all.map((l) => `${l}\n`).join(""));
  }
  append(name: string, line: string) {
    return appendPrivate(this.at(name), `${line}\n`);
  }
  has(name: string) {
    return stat(this.at(name)).then((s) => s.isFile(), () => false);
  }
  async list({ deep = false }: ListOptions = {}) {
    try {
      if (!deep) return await readdir(this.dir);
      const found = await readdir(this.dir, { withFileTypes: true, recursive: true });
      return found.filter((e) => e.isFile()).map((e) => relative(this.dir, join(e.parentPath, e.name)).split(sep).join("/"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }
  async move(from: string, to: string) {
    await access(this.at(from));
    await mkdir(dirname(this.at(to)), { recursive: true });
    await rename(this.at(from), this.at(to));
  }
  remove(name: string) {
    return rm(this.at(name));
  }
  async pathOf(name: string) {
    return this.at(name);
  }
}

/** A path means an ordinary folder or file: for scripts, tests and tools that work outside a workspace. */
export const asFolder = (at: string | Folder): Folder => (typeof at === "string" ? new PlainFolder(at) : at);
export const asFile = (at: string | FileRef): FileRef => (typeof at === "string" ? { folder: new PlainFolder(dirname(at)), name: basename(at) } : at);
