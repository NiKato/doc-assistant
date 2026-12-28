/**
 * Is a file what its name says? Looked at before it is parsed: a renamed file is refused with a clear reason, and a
 * Word file (a zip) that unpacks to far more than any document is never unpacked in full.
 */
import { inflateRawSync } from "node:zlib";
import { AppError } from "../errors";
import type { SourceType } from "../types";

/** Unpacked size of a whole Word file, pictures included. */
const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;

export function checkContent(bytes: Buffer, source: string, type: SourceType, maxUnpacked = MAX_UNPACKED_BYTES): void {
  if (type === "pdf") {
    // The mark may come a little later: some programs write a few bytes in front of it.
    if (!bytes.subarray(0, 1024).includes("%PDF-")) throw new AppError("INGEST", `${source} is not a PDF, whatever its name says (or it is damaged).`);
    return;
  }
  if (type === "docx") {
    const entries = zipEntries(bytes);
    // Usually word/document.xml, but some programs name it differently, e.g. word/document2.xml.
    if (!entries?.some((e) => /^word\/[^/]+\.xml$/.test(e.name))) throw new AppError("INGEST", `Could not read Word document ${source} (not a valid .docx?)`);
    let left = maxUnpacked;
    for (const e of entries) {
      left -= unpackedSize(bytes, e, left, source);
      if (left < 0) throw tooLarge(source);
    }
    return;
  }
  // The text formats never contain a zero byte; UTF-16 and nearly every binary format do.
  if (bytes.subarray(0, 8192).includes(0)) throw new AppError("INGEST", `${source} is not a plain text file (or not saved as UTF-8).`);
}

const tooLarge = (source: string) => new AppError("INGEST", `${source} unpacks to more than a document should and was not opened.`);

interface ZipEntry {
  name: string;
  method: number;
  packed: number;
  offset: number;
}

/** The zip's own table of contents, or undefined if this isn't a zip. */
function zipEntries(b: Buffer): ZipEntry[] | undefined {
  // The end record is 22 bytes plus a comment of up to 64 KB.
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > b.length) return undefined;
  const count = b.readUInt16LE(end + 10);
  let at = b.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > b.length || b.readUInt32LE(at) !== 0x02014b50) return undefined;
    const nameLength = b.readUInt16LE(at + 28);
    entries.push({
      name: b.toString("utf8", at + 46, at + 46 + nameLength),
      method: b.readUInt16LE(at + 10),
      packed: b.readUInt32LE(at + 20),
      offset: b.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
  }
  return entries;
}

/** Measured by unpacking, up to `limit`: the size a zip states about itself can be wrong on purpose. */
function unpackedSize(b: Buffer, e: ZipEntry, limit: number, source: string): number {
  if (e.offset + 30 > b.length || b.readUInt32LE(e.offset) !== 0x04034b50) throw new AppError("INGEST", `${source} is damaged.`);
  const start = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
  if (e.method === 0) return e.packed;
  if (e.method !== 8) throw new AppError("INGEST", `${source} is packed in a way Word doesn't use.`);
  if (e.packed === 0) return 0;
  try {
    return inflateRawSync(b.subarray(start, start + e.packed), { maxOutputLength: Math.max(limit, 1) }).length;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge(source);
    throw new AppError("INGEST", `${source} is damaged.`, { cause: err });
  }
}
