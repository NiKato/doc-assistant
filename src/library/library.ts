/**
 * Managing the documents folder: add or replace a file, archive it, restore it, delete it.
 *
 * The documents folder stays the single source of truth: these functions only change files in it, and the
 * caller then runs a sync, which brings the index in line. An archived file moves to `<docs>/.archive/`,
 * which ingestion skips, so its passages stop being searchable on the next sync but the file is kept.
 * Permanent deletion removes the file from the folder or the archive.
 */
import { access, constants, mkdir } from "node:fs/promises";
import { posix } from "node:path";
import { AppError } from "../errors";
import { sourceTypeFor } from "../ingest/loaders";
import { asFolder, type Folder } from "../storage/folder";

export const ARCHIVE_DIR = ".archive";
export const ARCHIVE_MANIFEST = "archive.json";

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
  private readonly folder: Folder;

  constructor(at: string | Folder) {
    this.folder = asFolder(at);
  }

  private archived(source: string) {
    return `${ARCHIVE_DIR}/${source}`;
  }

  /** Fails clearly when the folder can't be written (e.g. mounted read-only in the container). */
  async assertWritable(): Promise<void> {
    try {
      await mkdir(this.folder.dir, { recursive: true });
      await access(this.folder.dir, constants.W_OK);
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
    const replaced = await this.folder.has(s);
    // A new file is for this app only. One that others were given access to (a shared folder) keeps its permissions.
    // A sync running at the same moment sees the old or the new file, never half of one.
    await this.folder.write(s, bytes, { keepMode: true });
    // Uploading a document that was archived brings it back as the current one.
    await this.forget(s);
    return { source: s, replaced };
  }

  /** Move a document out of the searchable folder. Its file is kept under .archive/. */
  async archive(source: string, info: ArchiveInfo): Promise<ArchivedDocument> {
    const s = safeSource(source);
    await this.assertWritable();
    if (!(await this.folder.has(s))) throw new AppError("NOT_FOUND", `No document ${s} in the documents folder.`);
    await this.folder.move(s, this.archived(s));
    const entry: ArchivedDocument = { source: s, ...info, archivedAt: new Date().toISOString() };
    const list = (await this.listArchived()).filter((a) => a.source !== s);
    await this.saveManifest([entry, ...list]);
    return entry;
  }

  /** Put an archived document back; it becomes searchable again on the next sync. */
  async restore(source: string): Promise<{ source: string }> {
    const s = safeSource(source);
    await this.assertWritable();
    if (!(await this.folder.has(this.archived(s)))) throw new AppError("NOT_FOUND", `No archived document ${s}.`);
    if (await this.folder.has(s)) throw new AppError("CONFLICT", `${s} already exists in the documents folder; archive or delete it first.`);
    await this.folder.move(this.archived(s), s);
    await this.forget(s);
    return { source: s };
  }

  /** Delete the file for good, from the folder or the archive. Cannot be undone from this app. */
  async remove(source: string): Promise<{ source: string; from: "active" | "archive" }> {
    const s = safeSource(source);
    await this.assertWritable();
    if (await this.folder.has(s)) {
      await this.folder.remove(s);
      return { source: s, from: "active" };
    }
    if (await this.folder.has(this.archived(s))) {
      await this.folder.remove(this.archived(s));
      await this.forget(s);
      return { source: s, from: "archive" };
    }
    throw new AppError("NOT_FOUND", `No document ${s}.`);
  }

  /** Archived documents whose files are still in the archive, newest first. */
  async listArchived(): Promise<ArchivedDocument[]> {
    let list: ArchivedDocument[] = [];
    try {
      list = JSON.parse((await this.folder.read(`${ARCHIVE_DIR}/${ARCHIVE_MANIFEST}`)).toString("utf8")) as ArchivedDocument[];
    } catch {
      return [];
    }
    const present: ArchivedDocument[] = [];
    for (const a of list) if (await this.folder.has(this.archived(a.source))) present.push(a);
    return present;
  }

  private async forget(source: string) {
    const list = await this.listArchived();
    if (list.some((a) => a.source === source)) await this.saveManifest(list.filter((a) => a.source !== source));
  }

  private async saveManifest(list: ArchivedDocument[]) {
    await this.folder.write(`${ARCHIVE_DIR}/${ARCHIVE_MANIFEST}`, JSON.stringify(list, null, 2));
  }
}
