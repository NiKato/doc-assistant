import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { Embedder } from "../embeddings/embedder";
import { AppError } from "../errors";
import { asFolder, type Folder } from "../storage/folder";
import { type FileRecord, type IndexEntry, type IngestSettings, JsonVectorStore } from "../store/vectorStore";
import type { Chunk } from "../types";
import { type ChunkOptions, chunkDocument, embeddingText } from "./chunker";
import { parseDocumentBytes, sourceTypeFor } from "./loaders";
import { type Redacted, redactDocument, type RedactOptions, redactText } from "./redact";
import { type FileScanner, noScanner, type ScanMark } from "./scan";
import { sanitizeDocument } from "./sanitize";

type Quarantined = FileRecord["quarantined"][number];

export interface IngestReport {
  /** "full": everything parsed and embedded. "incremental": unchanged files reused from the previous index. */
  mode: "full" | "incremental";
  /** Why a sync fell back to a full rebuild (no previous index, embedder or settings changed). */
  fullReason: string | undefined;
  documents: number;
  chunks: number;
  embeddingTokens: number;
  added: string[];
  updated: string[];
  removed: string[];
  unchanged: number;
  /** Files that could not be indexed. `wasIndexed`: an older version was in the index and has now been dropped. */
  failures: { source: string; error: string; wasIndexed: boolean }[];
  /** Paragraphs dropped by the prompt-injection filter in files processed this run. Review these: they may be false positives. */
  quarantined: ({ source: string } & Quarantined)[];
  /** Likely duplicates or superseded versions that are both searchable. A person should decide which one stays. */
  duplicates: { reason: "same-content" | "same-title" | "same-name"; sources: string[] }[];
  store: JsonVectorStore;
}

export interface IngestOptions {
  sanitize: boolean;
  /** Default: nothing is taken out. */
  redact?: RedactOptions;
  /** Default: files are not scanned. */
  scanner?: FileScanner;
  /** The current index. Files whose bytes are unchanged reuse its chunks and vectors instead of being re-embedded. */
  previous?: JsonVectorStore;
  /**
   * Build an empty index when the folder has no documents, instead of failing. Only for a deliberate
   * removal of the last document: for a plain sync an empty folder more often means a missing mount.
   */
  allowEmpty?: boolean;
}

/**
 * Builds a complete index of `dir`: load → sanitize → chunk → embed. With `previous`, only new and changed
 * files are processed; files no longer in `dir` are dropped. Either way the result describes exactly the
 * files in `dir` now, so a removed or replaced policy stops being searchable once the index is saved.
 * One bad file is reported, not fatal.
 */
export async function ingestDirectory(
  dir: string | Folder,
  embedder: Embedder,
  chunking: ChunkOptions,
  opts: IngestOptions = { sanitize: true },
): Promise<IngestReport> {
  const folder = asFolder(dir);
  const files = await listFiles(folder);
  if (files.length === 0 && !opts.allowEmpty) throw new AppError("INGEST", `No supported documents (.md, .txt, .json, .csv, .pdf, .docx) in ${folder.dir}`);

  const settings: IngestSettings = { chunking: { maxChars: chunking.maxChars, overlapChars: chunking.overlapChars }, sanitize: opts.sanitize, ...(opts.redact && { redact: opts.redact }) };
  const scanner = opts.scanner ?? noScanner;
  const fullReason = reuseBlocker(opts.previous, embedder, settings);
  const prevFiles = new Map((fullReason ? [] : (opts.previous?.files ?? [])).map((f) => [f.source, f]));
  const everIndexed = new Set((opts.previous?.files ?? []).map((f) => f.source));
  // Version lineage survives a full rebuild: it depends only on what was indexed before, not on reuse.
  const lineage = new Map((opts.previous?.files ?? []).map((f) => [f.source, f]));

  const now = new Date().toISOString();
  const records: FileRecord[] = [];
  const reused: IndexEntry[] = [];
  const fresh: Chunk[] = [];
  const report = {
    added: [] as string[],
    updated: [] as string[],
    unchanged: 0,
    failures: [] as IngestReport["failures"],
    quarantined: [] as IngestReport["quarantined"],
  };

  for (const source of files) {
    try {
      const bytes = await folder.read(source);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const prev = prevFiles.get(source);
      const before = lineage.get(source);
      const mark = await scanned(scanner, bytes, source, before?.sha256 === sha256 ? before : undefined);
      if (prev && prev.sha256 === sha256) {
        const entries = opts.previous!.entries(prev.chunkIds);
        if (entries.length === prev.chunkIds.length && !leftover(opts, entries)) {
          reused.push(...entries);
          records.push({ ...prev, docId: prev.docId ?? docIdFor(source), version: prev.version ?? 1, ...(mark && { scan: mark }) });
          report.unchanged += 1;
          continue;
        }
        // Manifest and entries disagree (hand-edited index?), or it holds what is now taken out: rebuild this file.
      }

      const loaded = await parseDocumentBytes(bytes, source);
      // Before the filter below: its report quotes what it removes.
      const { doc: open, redacted } = opts.redact ? redactDocument(loaded, opts.redact) : { doc: loaded, redacted: [] as Redacted[] };
      const { doc, removed: quarantined } = opts.sanitize ? sanitizeDocument(open) : { doc: open, removed: [] as Quarantined[] };
      const docChunks = chunkDocument(doc, chunking);
      if (docChunks.length === 0) throw new Error("document produced no text");
      fresh.push(...docChunks);
      records.push({ source, sha256, title: doc.title, chunkIds: docChunks.map((c) => c.id), quarantined, indexedAt: now, ...(mark && { scan: mark }), ...(redacted.length && { redacted }), ...versionAfter(source, lineage.get(source), sha256) });
      report.quarantined.push(...quarantined.map((q) => ({ source, ...q })));
      // "updated" = an earlier version was indexed (including every file of a full rebuild over an old index).
      (everIndexed.has(source) ? report.updated : report.added).push(source);
    } catch (err) {
      report.failures.push({ source, error: err instanceof Error ? err.message : String(err), wasIndexed: everIndexed.has(source) });
    }
  }

  const present = new Set(files);
  const removed = [...everIndexed].filter((s) => !present.has(s)).sort();

  const { vectors, tokens } = fresh.length
    ? await embedder.embed(fresh.map(embeddingText), "document")
    : { vectors: [], tokens: 0 };
  const freshEntries = fresh.map((chunk, i) => ({ chunk, vector: vectors[i]! }));

  // Keep entries in file order so the index is deterministic regardless of which files were reused.
  const byId = new Map([...reused, ...freshEntries].map((e) => [e.chunk.id, e]));
  const entries = records.flatMap((r) => r.chunkIds.map((id) => byId.get(id)!));
  const store = JsonVectorStore.build(embedder.id, entries, { settings, files: records });

  return {
    mode: fullReason ? "full" : "incremental",
    fullReason,
    documents: records.length,
    chunks: entries.length,
    embeddingTokens: tokens,
    ...report,
    removed,
    duplicates: findDuplicates(records),
    store,
  };
}

/** `known`: this very file was indexed before. It keeps its mark, and its place if it can't be scanned right now. */
async function scanned(scanner: FileScanner, bytes: Buffer, source: string, known: FileRecord | undefined): Promise<ScanMark | null> {
  if (known?.scan) return known.scan;
  try {
    return await scanner.scan(bytes, source);
  } catch (err) {
    if (known && (err as { code?: string }).code === "SCAN_UNAVAILABLE") return null;
    throw err;
  }
}

/** An index from before redaction: does this file hold anything that is taken out today? */
function leftover({ redact, previous }: IngestOptions, entries: IndexEntry[]): boolean {
  if (!redact || previous!.settings?.redact) return false;
  return redactText(entries.map(({ chunk }) => [chunk.title, chunk.section ?? "", chunk.text].join("\n")).join("\n"), redact).redacted.length > 0;
}

/** Stable id for a path: the same document keeps it across versions and rebuilds. */
export function docIdFor(source: string): string {
  return `doc_${createHash("sha256").update(source).digest("hex").slice(0, 12)}`;
}

const MAX_HISTORY = 20;

/** Version fields for a file being (re)indexed: same bytes keep the version, new bytes add one. */
function versionAfter(source: string, prev: FileRecord | undefined, sha256: string): Pick<FileRecord, "docId" | "version" | "history"> {
  if (!prev) return { docId: docIdFor(source), version: 1, history: [] };
  const version = prev.version ?? 1;
  if (prev.sha256 === sha256) return { docId: prev.docId ?? docIdFor(source), version, history: prev.history ?? [] };
  const history = [{ version, sha256: prev.sha256, indexedAt: prev.indexedAt }, ...(prev.history ?? [])].slice(0, MAX_HISTORY);
  return { docId: prev.docId ?? docIdFor(source), version: version + 1, history };
}

/** Why the previous index can't be reused, or undefined if it can. */
function reuseBlocker(previous: JsonVectorStore | undefined, embedder: Embedder, settings: IngestSettings): string | undefined {
  if (!previous) return "no previous index";
  if (previous.embedderId !== embedder.id) return `embedder changed (${previous.embedderId} → ${embedder.id})`;
  if (!previous.files || !previous.settings) return "previous index has no file manifest";
  const { redact, ...rest } = previous.settings;
  const { redact: wanted, ...others } = settings;
  if (JSON.stringify(rest) !== JSON.stringify(others)) return "chunking or sanitize settings changed";
  if (redact && JSON.stringify(redact) !== JSON.stringify(wanted)) return "redaction settings changed";
  return undefined;
}

/** Version-like endings people put on file names: "policy-v2", "policy_2025-01", "policy (1)", "policy final". */
const VERSION_SUFFIX = /([\s._-]*(v\d+([._]\d+)*|rev\s?\d+|\d{4}([._-]\d{1,2}){0,2}|final|draft|old|new|copy|updated|\(\d+\)))+$/i;

export function nameStem(source: string): string {
  const stem = basename(source, extname(source)).toLowerCase().replace(VERSION_SUFFIX, "");
  return stem.replace(/[\s._-]+/g, " ").trim();
}

export function findDuplicates(records: Pick<FileRecord, "source" | "sha256" | "title">[]): IngestReport["duplicates"] {
  const out: IngestReport["duplicates"] = [];
  const seen = new Set<string>();
  const group = (reason: IngestReport["duplicates"][number]["reason"], key: (r: (typeof records)[number]) => string) => {
    const groups = new Map<string, string[]>();
    for (const r of records) {
      const k = key(r);
      if (k) groups.set(k, [...(groups.get(k) ?? []), r.source]);
    }
    for (const sources of groups.values()) {
      const id = [...sources].sort().join("\n");
      // Report each set of files once, under the strongest reason.
      if (sources.length > 1 && !seen.has(id)) {
        seen.add(id);
        out.push({ reason, sources: [...sources].sort() });
      }
    }
  };
  group("same-content", (r) => r.sha256);
  group("same-title", (r) => r.title.trim().toLowerCase());
  group("same-name", (r) => nameStem(r.source));
  return out;
}

async function listFiles(folder: Folder): Promise<string[]> {
  // A folder that isn't there (a drive not mounted) is not an empty one: that would empty the index.
  await access(folder.dir);
  // `strict`: a document that can't be opened stops the sync, instead of silently leaving the index.
  const names = await folder.list({ deep: true, strict: true });
  // Hidden files and anything under a hidden folder (.archive/ for archived documents, .git/…) are not indexed.
  return names.filter((n) => !n.split("/").some((part) => part.startsWith(".")) && sourceTypeFor(n) !== undefined).sort();
}
