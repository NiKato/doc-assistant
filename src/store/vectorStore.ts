import { createHash } from "node:crypto";
import { dot } from "../embeddings/embedder";
import { AppError } from "../errors";
import type { Redacted, RedactOptions } from "../ingest/redact";
import type { ScanMark } from "../ingest/scan";
import { asFile, type FileRef } from "../storage/folder";
import type { Chunk, RetrievalHit } from "../types";

export interface VectorStore {
  readonly embedderId: string;
  readonly size: number;
  search(queryVector: number[], topK: number): RetrievalHit[];
  get(chunkId: string): Chunk | undefined;
}

export interface IndexEntry {
  chunk: Chunk;
  vector: number[];
}

/** Settings that change how a file becomes chunks. If any differ, cached chunks can't be reused. */
export interface IngestSettings {
  chunking: { maxChars: number; overlapChars: number };
  sanitize: boolean;
  /** Absent in indexes from before 2026-12-28, whose files are checked one by one (ingest.ts). */
  redact?: RedactOptions;
}

/** One indexed file: lets a sync skip files whose bytes haven't changed and drop files that are gone. */
export interface FileRecord {
  source: string;
  sha256: string;
  title: string;
  chunkIds: string[];
  quarantined: { section: string | null; pattern: string; excerpt: string }[];
  indexedAt: string;
  /** Absent if the file was not scanned for malware. */
  scan?: ScanMark;
  /** Secrets and personal data that were taken out. Absent if there were none. */
  redacted?: Redacted[];
  /**
   * Stable id for the document at this path: kept when its content changes. Optional so indexes written
   * before versioning still load; the next sync fills it in.
   */
  docId?: string;
  /** 1 for the first indexed content, +1 each time a sync sees different bytes at the same path. */
  version?: number;
  /** Earlier versions' hashes and when each was indexed, newest first (the files themselves aren't kept). */
  history?: { version: number; sha256: string; indexedAt: string }[];
}

/** Different sets of readable documents kept ready. A new one costs one pass over the index. */
const MAX_VIEWS = 50;

interface IndexFile {
  version: 1;
  embedderId: string;
  createdAt: string;
  entries: IndexEntry[];
  /** Optional so indexes written before sync existed still load; such an index syncs as a full rebuild. */
  settings?: IngestSettings;
  files?: FileRecord[];
}

/**
 * Brute-force cosine search over an in-memory array, persisted as one JSON file.
 * O(n) per query is ~1ms for a few thousand chunks. Replace behind this interface
 * (pgvector, sqlite-vec, a hosted index) when the corpus or write rate outgrows it.
 */
export class JsonVectorStore implements VectorStore {
  private readonly byId: Map<string, Chunk>;
  private entryById: Map<string, IndexEntry> | undefined;
  private textHash: string | undefined;
  private readonly views = new Map<string, JsonVectorStore>();

  private constructor(private readonly data: IndexFile) {
    this.byId = new Map(data.entries.map((e) => [e.chunk.id, e.chunk]));
  }

  static build(
    embedderId: string,
    entries: IndexEntry[],
    manifest?: { settings: IngestSettings; files: FileRecord[] },
  ): JsonVectorStore {
    return new JsonVectorStore({ version: 1, embedderId, createdAt: new Date().toISOString(), entries, ...manifest });
  }

  static async load(at: string | FileRef, expectedEmbedderId: string): Promise<JsonVectorStore> {
    const { folder, name } = asFile(at);
    let raw: string;
    try {
      raw = (await folder.read(name)).toString("utf8");
    } catch (err) {
      if (err instanceof AppError) throw err; // it is there, but can't be decrypted
      throw new AppError("INDEX_MISSING", `No index at ${await folder.pathOf(name)}. Run \`npm run ingest\` first.`);
    }
    const data = JSON.parse(raw) as IndexFile;
    if (data.version !== 1) throw new AppError("INDEX_INCOMPATIBLE", `Unsupported index version ${String(data.version)}`);
    if (data.embedderId !== expectedEmbedderId) {
      throw new AppError(
        "INDEX_INCOMPATIBLE",
        `Index was built with "${data.embedderId}" but the configured embedder is "${expectedEmbedderId}". Re-run ingest.`,
      );
    }
    return new JsonVectorStore(data);
  }

  /**
   * Load whatever index is at `path` without the embedder check, or undefined if there is none or it
   * can't be read. For sync, which decides itself whether the old index is reusable.
   */
  static async loadUnchecked(at: string | FileRef): Promise<JsonVectorStore | undefined> {
    const { folder, name } = asFile(at);
    try {
      const data = JSON.parse((await folder.read(name)).toString("utf8")) as IndexFile;
      return data.version === 1 && Array.isArray(data.entries) ? new JsonVectorStore(data) : undefined;
    } catch {
      return undefined;
    }
  }

  async save(at: string | FileRef): Promise<void> {
    const { folder, name } = asFile(at);
    await folder.write(name, JSON.stringify(this.data)); // readers never see a half-written index
  }

  get createdAt(): string {
    return this.data.createdAt;
  }

  /**
   * Fingerprint of the searchable text. Unlike createdAt it stays the same when a sync finds nothing
   * changed, and it changes with any edit, addition, archive or delete.
   */
  get contentHash(): string {
    if (!this.textHash) {
      const h = createHash("sha256");
      for (const { chunk } of this.data.entries) h.update(JSON.stringify([chunk.id, chunk.title, chunk.section, chunk.text]));
      this.textHash = h.digest("hex");
    }
    return this.textHash;
  }

  get settings(): IngestSettings | undefined {
    return this.data.settings;
  }

  get files(): FileRecord[] | undefined {
    return this.data.files;
  }

  /**
   * The same index with only these documents in it. Search, fingerprint and list then know nothing of the others, so
   * a restricted document is gone before anything is scored.
   */
  only(sources: ReadonlySet<string>): JsonVectorStore {
    const { entries, files, ...rest } = this.data;
    const all = new Set([...entries.map((e) => e.chunk.source), ...(files ?? []).map((f) => f.source)]);
    const kept = [...all].filter((s) => sources.has(s)).sort();
    if (kept.length === all.size) return this;
    const key = JSON.stringify(kept);
    let view = this.views.get(key);
    if (!view) {
      if (this.views.size >= MAX_VIEWS) this.views.clear();
      view = new JsonVectorStore({ ...rest, entries: entries.filter((e) => sources.has(e.chunk.source)), ...(files && { files: files.filter((f) => sources.has(f.source)) }) });
      this.views.set(key, view);
    }
    return view;
  }

  /** Stored entries (chunk + vector) for the given ids, in that order; missing ids are skipped. */
  entries(chunkIds: string[]): IndexEntry[] {
    this.entryById ??= new Map(this.data.entries.map((e) => [e.chunk.id, e]));
    return chunkIds.flatMap((id) => this.entryById!.get(id) ?? []);
  }

  get embedderId(): string {
    return this.data.embedderId;
  }

  get size(): number {
    return this.data.entries.length;
  }

  get(chunkId: string): Chunk | undefined {
    return this.byId.get(chunkId);
  }

  search(queryVector: number[], topK: number): RetrievalHit[] {
    return this.data.entries
      .map((e) => ({ chunk: e.chunk, score: dot(queryVector, e.vector) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}
