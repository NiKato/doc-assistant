/**
 * The same folder with everything in it encrypted. On disk a file is called <area>-<hash>.kdoc; its real name is
 * sealed inside, so a stolen disk shows how many files there are, how large and when they changed, and nothing else.
 *
 * Two kinds of file:
 *   whole  "KDF1" | key version | length of the sealed name | sealed name | sealed content
 *   log    "KDL1", then one line per entry: <key version>.<n for the name, l for a line>.<base64 of the sealed text>
 * A log can be appended to by several processes without reading it. The price: each line is protected on its own, so
 * a line taken out by someone with access to the disk is not noticed. The same goes for putting back an older copy of
 * a whole file.
 */
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { appendFile, link, open as openFile, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DataKeys } from "../crypto/dataKeys";
import { type Context, open, seal } from "../crypto/envelope";
import { AppError } from "../errors";
import { OWNER_ONLY, writePrivate } from "../privateFiles";
import type { WorkspaceRef } from "../tenancy/context";
import type { Folder, ListOptions } from "./folder";

const WHOLE = "KDF1";
const LOG = "KDL1";
const HEADER = 4 + 4 + 2;
const EXTENSION = ".kdoc";
const MAX_NAME_BYTES = 4096;

export const isEncryptedName = (file: string) => /^[a-z-]+-[0-9a-f]{64}\.kdoc$/.test(file);

/** The same name typed on a Mac and elsewhere can differ in how accents are stored. */
const canonical = (name: string) => name.normalize("NFC");

export class EncryptedFolder implements Folder {
  readonly encrypted = true;
  /** Names already read, by the name on disk: the two always belong together. */
  private readonly names = new Map<string, string>();
  private nameKey: Buffer | undefined;

  constructor(
    readonly dir: string,
    private readonly area: string,
    private readonly owner: WorkspaceRef,
    private readonly keys: () => Promise<DataKeys>,
  ) {}

  private context(version: number, kind: "name" | "content" | "line", name?: string): Context {
    return ["katodoc file", 1, version, this.owner.orgId, this.owner.workspaceId, this.area, kind, ...(name === undefined ? [] : [canonical(name)])];
  }

  private async diskName(name: string): Promise<string> {
    this.nameKey ??= Buffer.from(hkdfSync("sha256", (await this.keys()).first.key, "", "katodoc names v1", 32));
    const hash = createHmac("sha256", this.nameKey).update(JSON.stringify([this.owner.orgId, this.owner.workspaceId, this.area, canonical(name)])).digest("hex");
    return `${this.area}-${hash}${EXTENSION}`;
  }

  async pathOf(name: string) {
    return join(this.dir, await this.diskName(name));
  }

  private damaged(path: string, cause?: unknown) {
    return new AppError("CONFIG", `${path} can't be opened: it is damaged, or it was copied there from another place.`, { cause });
  }

  private async keyFor(version: number, path: string): Promise<Buffer> {
    const key = (await this.keys()).get(version);
    if (!key) throw new AppError("CONFIG", `${path} was written with data key ${version}, which is not among the keys here. Put the file with the data keys back from the backup.`);
    return key;
  }

  async read(name: string) {
    const path = await this.pathOf(name);
    const file = await readFile(path);
    if (file.toString("latin1", 0, 4) === LOG) return Buffer.from((await this.openLines(file, name, path)).map((l) => `${l}\n`).join(""));
    if (file.length < HEADER || file.toString("latin1", 0, 4) !== WHOLE) throw this.damaged(path);
    const version = file.readUInt32BE(4);
    const key = await this.keyFor(version, path);
    try {
      return open(key, this.context(version, "content", name), file.subarray(HEADER + file.readUInt16BE(8)));
    } catch (err) {
      throw this.damaged(path, err);
    }
  }

  async readLines(name: string) {
    return (await this.read(name)).toString("utf8").split("\n").filter((l) => l.trim());
  }

  private async openLines(file: Buffer, name: string, path: string): Promise<string[]> {
    const out: string[] = [];
    let bad = 0;
    for (const line of file.toString("latin1").split("\n").slice(1)) {
      if (!line) continue;
      const [version, kind, sealed] = line.split(".");
      if (kind === "n") continue;
      if (kind !== "l" || !/^\d+$/.test(version!)) {
        bad += 1;
        continue;
      }
      const key = await this.keyFor(Number(version), path);
      try {
        out.push(open(key, this.context(Number(version), "line", name), Buffer.from(sealed ?? "", "base64")).toString("utf8"));
      } catch {
        bad += 1;
      }
    }
    // One line cut off by a crash is normal. If none opens, the file isn't the one it claims to be.
    if (bad > 1 && !out.length) throw this.damaged(path);
    if (bad) console.error(JSON.stringify({ level: "error", msg: "log lines skipped: damaged", file: path, count: bad }));
    return out;
  }

  async write(name: string, content: string | Buffer) {
    const { version, key } = (await this.keys()).current;
    const sealedName = seal(key, this.context(version, "name"), this.nameBytes(name));
    const header = Buffer.alloc(HEADER);
    header.write(WHOLE, "latin1");
    header.writeUInt32BE(version, 4);
    header.writeUInt16BE(sealedName.length, 8);
    await writePrivate(await this.pathOf(name), Buffer.concat([header, sealedName, seal(key, this.context(version, "content", name), Buffer.from(content))]));
  }

  private nameBytes(name: string) {
    const bytes = Buffer.from(name, "utf8");
    if (!bytes.length || bytes.length > MAX_NAME_BYTES) throw new AppError("INPUT", "The file name is too long.");
    return bytes;
  }

  private async sealLines(kind: "n" | "l", name: string, texts: string[]): Promise<string> {
    const { version, key } = (await this.keys()).current;
    const context = kind === "n" ? this.context(version, "name") : this.context(version, "line", name);
    return texts.map((t) => `${version}.${kind}.${seal(key, context, Buffer.from(t, "utf8")).toString("base64")}\n`).join("");
  }

  private async logStart(name: string) {
    this.nameBytes(name);
    return `${LOG}\n${await this.sealLines("n", name, [name])}`;
  }

  async writeLines(name: string, lines: string[]) {
    await writePrivate(await this.pathOf(name), (await this.logStart(name)) + (await this.sealLines("l", name, lines)));
  }

  async append(name: string, line: string) {
    const path = await this.pathOf(name);
    const sealed = await this.sealLines("l", name, [line]);
    if (!(await exists(path))) {
      // The start of the file must come first even if another process begins the same log at this moment.
      const start = await this.logStart(name);
      const draft = join(this.dir, `.${randomBytes(8).toString("hex")}.tmp`);
      await writePrivate(draft, start);
      try {
        await link(draft, path).catch(async (err: NodeJS.ErrnoException) => {
          if (err.code !== "EEXIST") await writeFile(path, start, { mode: OWNER_ONLY, flag: "ax" }); // a disk without hard links
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      } finally {
        await rm(draft, { force: true });
      }
    }
    await appendFile(path, sealed, { mode: OWNER_ONLY });
  }

  async has(name: string) {
    return exists(await this.pathOf(name));
  }

  /** Its real name, checked against the name on disk. */
  private async nameOf(file: string): Promise<string> {
    const known = this.names.get(file);
    if (known !== undefined) return known;
    const path = join(this.dir, file);
    const start = Buffer.alloc(16_384); // more than the longest name takes in either kind
    const handle = await openFile(path);
    let size: number;
    try {
      size = (await handle.read(start, 0, start.length, 0)).bytesRead;
    } finally {
      await handle.close();
    }
    const kind = start.toString("latin1", 0, 4);
    let version: number;
    let sealed: Buffer;
    if (kind === WHOLE && size >= HEADER) {
      version = start.readUInt32BE(4);
      sealed = start.subarray(HEADER, Math.min(size, HEADER + start.readUInt16BE(8)));
    } else {
      const m = kind === LOG ? /^KDL1\n(\d+)\.n\.([^\n]+)\n/.exec(start.toString("latin1", 0, size)) : null;
      if (!m) throw this.damaged(path);
      version = Number(m[1]);
      sealed = Buffer.from(m[2]!, "base64");
    }
    const key = await this.keyFor(version, path);
    let name: string;
    try {
      name = open(key, this.context(version, "name"), sealed).toString("utf8");
    } catch (err) {
      throw this.damaged(path, err);
    }
    if ((await this.diskName(name)) !== file) throw this.damaged(path);
    this.names.set(file, name);
    return name;
  }

  async list({ deep = false, strict = false }: ListOptions = {}) {
    const files = await readdir(this.dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [] as string[];
      throw err;
    });
    const out: string[] = [];
    for (const file of files) {
      if (!file.startsWith(`${this.area}-`) || !isEncryptedName(file) || file.length !== this.area.length + 1 + 64 + EXTENSION.length) continue;
      try {
        const name = await this.nameOf(file);
        if (deep || !name.includes("/")) out.push(name);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // removed meanwhile
        if (strict) throw err;
        console.error(JSON.stringify({ level: "error", msg: "file skipped: it can't be opened", file: join(this.dir, file), error: String(err) }));
      }
    }
    return out;
  }

  /** The name is part of what is sealed, so the file is written again. */
  async move(from: string, to: string) {
    await this.write(to, await this.read(from));
    await this.remove(from);
  }

  async remove(name: string) {
    await rm(await this.pathOf(name));
  }
}

const exists = (path: string) => stat(path).then((s) => s.isFile(), () => false);
