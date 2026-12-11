/**
 * Managing the documents folder: add or replace a file, archive it, restore it, delete it.
 *
 * The documents folder stays the single source of truth: these functions only change files in it, and the
 * caller then runs a sync, which brings the index in line. An archived file moves to `<docs>/.archive/`,
 * which ingestion skips, so its passages stop being searchable on the next sync but the file is kept.
 * Permanent deletion removes the file from the folder or the archive.
 */
import { access, constants, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, normalize, posix } from "node:path";
import { AppError } from "../errors";
import { sourceTypeFor } from "../ingest/loaders";

export const ARCHIVE_DIR = ".archive";
const ARCHIVE_MANIFEST = "archive.json";

export interface ArchivedDocument {
  source: string;
  docId: string | null;
  version: number | null;
  title: string | null;
  archivedAt: string;
}

/** What the index knew about a document when it was archived, so the archive list can show it. */
export type ArchiveInfo = Pick<ArchivedDocument, "docId" | "version" | "title">;

/**
 * A safe relative path inside the documents folder, with forward slashes. Rejects absolute paths, "..",
 * hidden segments (the archive lives in one) and unsupported file types.
 */
export function safeSource(input: string): string {
  const s = input.replaceAll("\\", "/").trim();
  if (!s || s.startsWith("/") || /^[a-zA-Z]:/.test(s)) throw new AppError("INPUT", "Give a file name or a path inside the documents folder.");
  const parts = posix.normalize(s).split("/");
  if (parts.some((p) => p === ".." || p === "." || p === "" || p.startsWith("."))) {
    throw new AppError("INPUT", `"${input}" is not an allowed document path.`);
  }
  if (parts.some((p) => /[\u0000-\u001f]/.test(p))) throw new AppError("INPUT", "The file name contains control characters.");
  if (!sourceTypeFor(parts.at(-1)!)) {
    throw new AppError("INPUT", `Unsupported file type: ${parts.at(-1)} (use PDF, Word .docx, Markdown, .txt, CSV or JSON).`);
  }
  return parts.join("/");
}

export class DocumentLibrary {
  constructor(readonly docsDir: string) {}

  private abs(source: string) {
    return join(this.docsDir, normalize(source));
  }
  private archived(source: string) {
    return join(this.docsDir, ARCHIVE_DIR, normalize(source));
  }

  /** Fails clearly when the folder can't be written (e.g. mounted read-only in the container). */
  async assertWritable(): Promise<void> {
    try {
      await mkdir(this.docsDir, { recursive: true });
      await access(this.docsDir, constants.W_OK);
    } catch {
      throw new AppError(
        "READ_ONLY",
        "The documents folder is read-only in this installation. Add or remove files in the shared folder and run a sync, or make the folder writable to manage documents here.",
      );
    }
  }

  /** Add a file, or replace the file at the same path (the next sync records it as a new version). */
  async put(source: string, bytes: Buffer): Promise<{ source: string; replaced: boolean }> {
    const s = safeSource(source);
    if (bytes.length === 0) throw new AppError("INPUT", "The file is empty.");
    await this.assertWritable();
    const target = this.abs(s);
    const replaced = await exists(target);
    await mkdir(dirname(target), { recursive: true });
    const tmp = join(dirname(target), `.${posix.basename(s)}.upload`);
    await writeFile(tmp, bytes);
    await rename(tmp, target); // a sync running at the same moment sees the old or the new file, never half of one
    // Uploading a document that was archived brings it back as the current one.
    await this.forget(s);
    return { source: s, replaced };
  }

  /** Move a document out of the searchable folder. Its file is kept under .archive/. */
  async archive(source: string, info: ArchiveInfo): Promise<ArchivedDocument> {
    const s = safeSource(source);
    await this.assertWritable();
    if (!(await exists(this.abs(s)))) throw new AppError("NOT_FOUND", `No document ${s} in the documents folder.`);
    await mkdir(dirname(this.archived(s)), { recursive: true });
    await rename(this.abs(s), this.archived(s));
    const entry: ArchivedDocument = { source: s, ...info, archivedAt: new Date().toISOString() };
    const list = (await this.listArchived()).filter((a) => a.source !== s);
    await this.saveManifest([entry, ...list]);
    return entry;
  }

  /** Put an archived document back; it becomes searchable again on the next sync. */
  async restore(source: string): Promise<{ source: string }> {
    const s = safeSource(source);
    await this.assertWritable();
    if (!(await exists(this.archived(s)))) throw new AppError("NOT_FOUND", `No archived document ${s}.`);
    if (await exists(this.abs(s))) throw new AppError("CONFLICT", `${s} already exists in the documents folder; archive or delete it first.`);
    await mkdir(dirname(this.abs(s)), { recursive: true });
    await rename(this.archived(s), this.abs(s));
    await this.forget(s);
    return { source: s };
  }

  /** Delete the file for good, from the folder or the archive. Cannot be undone from this app. */
  async remove(source: string): Promise<{ source: string; from: "active" | "archive" }> {
    const s = safeSource(source);
    await this.assertWritable();
    if (await exists(this.abs(s))) {
      await rm(this.abs(s));
      return { source: s, from: "active" };
    }
    if (await exists(this.archived(s))) {
      await rm(this.archived(s));
      await this.forget(s);
      return { source: s, from: "archive" };
    }
    throw new AppError("NOT_FOUND", `No document ${s}.`);
  }

  /** Archived documents whose files are still in the archive, newest first. */
  async listArchived(): Promise<ArchivedDocument[]> {
    let list: ArchivedDocument[] = [];
    try {
      list = JSON.parse(await readFile(join(this.docsDir, ARCHIVE_DIR, ARCHIVE_MANIFEST), "utf8")) as ArchivedDocument[];
    } catch {
      return [];
    }
    const present: ArchivedDocument[] = [];
    for (const a of list) if (await exists(this.archived(a.source))) present.push(a);
    return present;
  }

  private async forget(source: string) {
    const list = await this.listArchived();
    if (list.some((a) => a.source === source)) await this.saveManifest(list.filter((a) => a.source !== source));
  }

  private async saveManifest(list: ArchivedDocument[]) {
    const dir = join(this.docsDir, ARCHIVE_DIR);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ARCHIVE_MANIFEST), JSON.stringify(list, null, 2));
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}
