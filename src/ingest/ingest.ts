import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";
import type { Embedder } from "../embeddings/embedder";
import { AppError } from "../errors";
import { type FileRecord, type IndexEntry, type IngestSettings, JsonVectorStore } from "../store/vectorStore";
import type { Chunk } from "../types";
import { type ChunkOptions, chunkDocument, embeddingText } from "./chunker";
import { loadDocument, sourceTypeFor } from "./loaders";
import { sanitizeText } from "./sanitize";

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
  dir: string,
  embedder: Embedder,
  chunking: ChunkOptions,
  opts: IngestOptions = { sanitize: true },
): Promise<IngestReport> {
  const files = await listFiles(dir);
  if (files.length === 0 && !opts.allowEmpty) throw new AppError("INGEST", `No supported documents (.md, .txt, .json, .csv, .pdf, .docx) in ${dir}`);

  const settings: IngestSettings = { chunking: { maxChars: chunking.maxChars, overlapChars: chunking.overlapChars }, sanitize: opts.sanitize };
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

  for (const abs of files) {
    const source = relative(dir, abs).split(sep).join("/");
    try {
      const bytes = await readFile(abs);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const prev = prevFiles.get(source);
      if (prev && prev.sha256 === sha256) {
        const entries = opts.previous!.entries(prev.chunkIds);
        if (entries.length === prev.chunkIds.length) {
          reused.push(...entries);
          records.push({ ...prev, docId: prev.docId ?? docIdFor(source), version: prev.version ?? 1 });
          report.unchanged += 1;
          continue;
        }
        // Manifest and entries disagree (hand-edited index?): fall through and rebuild this file.
      }

      const doc = await loadDocument(abs, source);
      const quarantined: Quarantined[] = [];
      if (opts.sanitize) {
        doc.sections = doc.sections
          .map((section) => {
            const { text, removed } = sanitizeText(section.text);
            for (const r of removed) quarantined.push({ section: section.heading, ...r });
            return { ...section, text };
          })
          .filter((s) => s.text.length > 0);
      }
      const docChunks = chunkDocument(doc, chunking);
      if (docChunks.length === 0) throw new Error("document produced no text");
      fresh.push(...docChunks);
      records.push({ source, sha256, title: doc.title, chunkIds: docChunks.map((c) => c.id), quarantined, indexedAt: now, ...versionAfter(source, lineage.get(source), sha256) });
      report.quarantined.push(...quarantined.map((q) => ({ source, ...q })));
      // "updated" = an earlier version was indexed (including every file of a full rebuild over an old index).
      (everIndexed.has(source) ? report.updated : report.added).push(source);
    } catch (err) {
      report.failures.push({ source, error: err instanceof Error ? err.message : String(err), wasIndexed: everIndexed.has(source) });
    }
  }

  const present = new Set(files.map((abs) => relative(dir, abs).split(sep).join("/")));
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
  if (JSON.stringify(previous.settings) !== JSON.stringify(settings)) return "chunking or sanitize settings changed";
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

function isUnderHiddenDir(rel: string): boolean {
  return rel.split(sep).some((part) => part.startsWith(".") && part !== "." && part !== "..");
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    // Hidden files and anything under a hidden folder (.archive/ for archived documents, .git/…) are not indexed.
    .filter((e) => e.isFile() && !e.name.startsWith(".") && !isUnderHiddenDir(relative(dir, e.parentPath)) && sourceTypeFor(e.name) !== undefined)
    .map((e) => join(e.parentPath, e.name))
    .sort();
}
