import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { AppConfig } from "./config";
import type { DataKeys } from "./crypto/dataKeys";
import type { Embedder } from "./embeddings/embedder";
import { LocalHashEmbedder } from "./embeddings/local";
import { VoyageEmbedder } from "./embeddings/voyage";
import { extract, type ExtractionResult } from "./extraction/extract";
import { AppError, toAppError } from "./errors";
import { type ExtractionKind, resolveSpec } from "./extraction/schemas";
import { noRecord, RecordStore, recordSummary, recordView, type RecordSummary, type RecordView, type SavedRecord } from "./extraction/records";
import type { FieldChange } from "./extraction/review";
import { type IngestReport, ingestDirectory } from "./ingest/ingest";
import { parseDocumentBytes } from "./ingest/loaders";
import { forgetExcerpts, saveReport } from "./ingest/reports";
import { AuditLog, type AuditSink, DailyJsonlAuditSink } from "./observability/audit";
import type { NormalizedDocument } from "./types";
import { AnthropicStructuredLlm } from "./llm/anthropic";
import { OllamaStructuredLlm } from "./llm/ollama";
import type { StructuredLlm } from "./llm/structuredLlm";
import { JsonlTraceSink, Trace, type TraceSink } from "./observability/trace";
import { answerQuestion } from "./qa/answer";
import { QA_MESSAGE_OPENING, QA_SYSTEM_PROMPT } from "./qa/prompt";
import { PreparedAnswers } from "./qa/prepared";
import { AnswerMemory } from "./qa/reuse";
import { QaModelOutput, type FoundPassage, type QaResult } from "./qa/schema";
import { buildEntry, changesSince, ObligationRegister, type RegisterDocument, type RegisterEntry, type ReviewInput } from "./register/register";
import { sentencesIn, type DocumentSentence } from "./register/duties";
import { Retriever } from "./retrieval/retriever";
import { openStorage } from "./storage/storage";
import { type FileRecord, JsonVectorStore } from "./store/vectorStore";
import { OllamaEmbedder } from "./embeddings/ollama";
import type { PolicyRecord } from "./extraction/schemas";
import { type RemovedPassage, sanitizeDocument, sanitizeText } from "./ingest/sanitize";
import { redactDocument, type Redacted, redactText } from "./ingest/redact";
import { createScanner, type FileScanner } from "./ingest/scan";
import type { Access, DocumentAccess, DocumentBook, Reader } from "./library/book";
import { DocumentLibrary, safeSource } from "./library/library";
import { SampleDocuments, type SamplesState } from "./library/samples";
import type { DocumentAuditRecord } from "./observability/audit";

export function createEmbedder(cfg: AppConfig["embeddings"]): Embedder {
  switch (cfg.provider) {
    case "voyage":
      return new VoyageEmbedder(cfg.apiKey, cfg.model);
    case "ollama":
      return new OllamaEmbedder(cfg);
    case "local":
      return new LocalHashEmbedder();
  }
}

export const createLlm = ({ llm, pricing }: AppConfig): StructuredLlm => (llm.provider === "ollama" ? new OllamaStructuredLlm(llm) : new AnthropicStructuredLlm(llm, pricing));

/** A built-in kind ("policy", "contract", "invoice") or a request's own fields. */
export type ExtractionRequest = ExtractionKind | { custom: unknown };
const kindLabel = (k: ExtractionRequest) => (typeof k === "string" ? k : "custom");

export interface ServiceOverrides {
  embedder?: Embedder;
  llm?: StructuredLlm;
  sink?: TraceSink;
  audit?: AuditSink;
  /** Folder with the shipped sample documents. */
  samplesDir?: string;
  /** Where the data keys come from, if not from the file beside the data. */
  dataKeys?: () => Promise<DataKeys>;
  /** Who may read which document. Without it, everybody who may use the service reads all of them. */
  book?: DocumentBook;
  scanner?: FileScanner;
}

export interface AskOptions {
  /** Ask the model even if this question was already answered from the same documents. */
  fresh?: boolean;
  /** The passages found, as soon as the search is done and before the model starts. */
  onPassages?: (passages: FoundPassage[]) => void;
}

/** Ollama unloads an idle model after 5 minutes by default. */
const STAYS_READY_MS = 4 * 60_000;

/** Callers that don't say who they are (scripts, tests) are recorded as "cli". */
const CLI: Reader = { userId: "cli" };

/**
 * Composition root: the only place that wires concrete implementations together.
 * An HTTP handler, a queue worker or a Next.js route would call these same methods.
 */
export function createService(config: AppConfig, overrides: ServiceOverrides = {}) {
  const embedder = overrides.embedder ?? createEmbedder(config.embeddings);
  const storage = openStorage(config, undefined, overrides.dataKeys);
  const documents = storage.folder("documents");
  const reports = storage.folder("indexing-reports");
  const sink = overrides.sink ?? new JsonlTraceSink(storage.traces);
  let llm = overrides.llm;
  let retriever: Retriever | undefined;
  /** createdAt of the index behind `retriever`: recorded with each answer so it can be tied to a document set. */
  let indexVersion: string | null = null;
  /** The index behind `retriever`, for listing what the assistant knows. */
  let currentStore: JsonVectorStore | undefined;
  const audit = new AuditLog(config.audit, overrides.audit ?? new DailyJsonlAuditSink(storage.folder("audit")));
  const modelId = `${config.llm.provider}:${config.llm.model ?? "unknown"}`;

  const getLlm = () => (llm ??= createLlm(config));
  const getRetriever = async () => {
    if (!retriever) {
      const store = await JsonVectorStore.load(storage.index, embedder.id);
      retriever = new Retriever(embedder, store, config.retrieval);
      indexVersion = store.createdAt;
      currentStore = store;
    }
    return retriever;
  };
  const { book } = overrides;
  const scanner = overrides.scanner ?? createScanner(config.scan);
  const noDocument = (source: string) => new AppError("NOT_FOUND", `No document ${source}.`);
  const readable = async (who: Reader) => (book ? book.readable(who) : "all");
  /**
   * The index as this person may see it. Everything that hands out document text or names starts here. Looked up each
   * time, not kept from the start of a request: a question can wait for minutes, and the right can be gone by then.
   */
  const viewFor = async (who: Reader) => {
    for (;;) {
      await getRetriever();
      const whole = currentStore!;
      const allowed = await readable(who);
      // Rights and text have to belong together: at the same path there may be another document by now.
      if (whole !== currentStore) continue;
      const may = (source: string) => allowed === "all" || allowed.has(source);
      return { whole, may, all: allowed === "all", store: allowed === "all" ? whole : whole.only(allowed) };
    }
  };
  const redaction = async () => ({ secrets: config.redact.secrets, personal: config.redact.personal || ((await book?.redactsPersonal()) ?? false) });
  /** What leaves a document before anything reads it: secrets, personal data if asked for, then instructions to an AI. */
  const clean = async (doc: NormalizedDocument) => {
    const { doc: open, redacted } = redactDocument(doc, await redaction());
    return { ...(config.sanitizeOnIngest ? sanitizeDocument(open) : { doc: open, removed: [] }), redacted };
  };
  const memory = new AnswerMemory();
  const prepared = PreparedAnswers.load(config.preparedAnswersPath, modelId);
  /** When the model last read the question instructions, and a warm-up still going on. */
  let readyAt = -Infinity;
  let warming: Promise<void> | undefined;
  const newTrace = (op: string) => new Trace(op, sink, config.pricing);

  /**
   * Load the index from disk and swap it in. Requests already running keep the retriever they started
   * with; new ones see the new index. If loading fails, the current index stays in use.
   */
  const reloadIndex = async () => {
    const store = await JsonVectorStore.load(storage.index, embedder.id);
    retriever = new Retriever(embedder, store, config.retrieval);
    indexVersion = store.createdAt;
    currentStore = store;
    return { chunks: store.size, createdAt: store.createdAt };
  };

  const records = new RecordStore(storage.folder("records"));
  /**
   * Documents deleted for good take the text read from them along: register lines, records people saved, and what the
   * logs quote. That a document was there, who asked and when stays in the logs.
   */
  const forget = async (sources: string[], ctx: Reader) => {
    const gone: SavedRecord[] = [];
    for (const source of sources) {
      await register.remove(source);
      gone.push(...(await records.removeSource(source)));
    }
    await forgetExcerpts(reports, sources);
    await audit.forgetDocuments(sources, gone.map((r) => r.id));
    for (const r of gone) await audit.record(ctx, "delete", r, undefined, "document deleted");
  };
  /** Is there such a file, whether it could be indexed or is archived? */
  const known = async (source: string) => (await documents.has(source)) || (await library.listArchived()).some((a) => a.source === source);
  const noAccounts = () => new AppError("CONFLICT", "Restricting a document to certain people needs an account for each of them (TENANCY=multi).");
  /** A person's own records, without those read from a document that is closed to them by now. */
  const ownRecords = async (who: Reader) => {
    const allowed = await readable(who);
    return (await records.list(who.userId)).filter((r) => allowed === "all" || r.source === undefined || allowed.has(r.source));
  };
  const ownRecord = async (id: string, who: Reader) => {
    const record = await records.get(who.userId, id);
    const allowed = await readable(who);
    if (allowed !== "all" && record.source !== undefined && !allowed.has(record.source)) throw noRecord();
    return record;
  };
  const register = new ObligationRegister(storage.register, storage.folder("register-backups"));
  /** A document's text as the register sees it: cleaned, as in the search index. */
  const readForRegister = async (source: string) => {
    const bytes = await documents.read(source);
    return { bytes, doc: (await clean(await parseDocumentBytes(bytes, source))).doc };
  };
  /** One document read by the model and checked line by line. Saves nothing. */
  const readEntry = async (source: string) => {
    const { bytes, doc } = await readForRegister(source);
    const result = (await runExtraction("policy", documentText(doc))) as ExtractionResult<PolicyRecord>;
    return { bytes, doc, result, entry: buildEntry(doc, result, { sha256: sha256Of(bytes), model: modelId }) };
  };
  /** Changed documents are looked at on every visit to the register; parse each version once. */
  const parsed = new Map<string, { sha256: string; sentences: DocumentSentence[] }>();
  const changedText = async (source: string, sha256: string) => {
    if (parsed.get(source)?.sha256 !== sha256) parsed.set(source, { sha256, sentences: sentencesIn((await readForRegister(source)).doc) });
    return parsed.get(source)!.sentences;
  };
  const library = new DocumentLibrary(documents);
  const samples = new SampleDocuments(overrides.samplesDir ?? join(import.meta.dirname, "../data/docs"), documents);

  /**
   * One change to the documents folder, then a sync so answers follow it at once, then an audit record.
   * If the sync fails the file change stays (the folder is the source of truth) and the error is returned.
   */
  const changeDocuments = async <T extends { source: string }>(
    action: DocumentAuditRecord["action"] | ((r: T) => DocumentAuditRecord["action"]),
    source: string,
    ctx: Reader,
    change: () => Promise<T>,
    bytes?: Buffer,
  ) => {
    const started = performance.now();
    let done: T | undefined;
    try {
      done = await change();
      const sync = await runIndexing("sync", config.docsDir, true);
      const failure = sync.failures.find((f) => f.source === done!.source);
      await audit.document(ctx, {
        action: typeof action === "function" ? action(done) : action,
        source: done.source,
        bytes,
        indexVersion: sync.indexCreatedAt,
        latencyMs: Math.round(performance.now() - started),
        error: failure ? { code: "INGEST", message: failure.error } : undefined,
      });
      return { ...done, indexVersion: sync.indexCreatedAt, indexed: !failure, failure: failure?.error ?? null };
    } catch (err) {
      const e = toAppError(err);
      await audit.document(ctx, {
        action: typeof action === "function" ? (done ? action(done) : "add") : action,
        source: done?.source ?? source,
        bytes,
        indexVersion: null,
        latencyMs: Math.round(performance.now() - started),
        error: { code: e.code, message: e.message },
      });
      throw e;
    }
  };

  /** The same for several files at once: one sync, and an audit record for each. */
  const changeSamples = async (action: "add" | "delete", files: { source: string; bytes?: Buffer }[], ctx: Reader, change: (source: string, bytes?: Buffer) => Promise<unknown>) => {
    const started = performance.now();
    for (const f of files) if (f.bytes) await scanner.scan(f.bytes, f.source);
    if (action === "add" && book) {
      // All entered before the first is stored: if one is too much for the limits, none is.
      const entered: { undo(): Promise<void> }[] = [];
      try {
        for (const f of files) entered.push(await book.prepare(f.source, false, f.bytes!.length));
      } catch (err) {
        for (const e of entered) await e.undo().catch(() => undefined);
        throw err;
      }
    }
    for (const f of files) {
      await change(f.source, f.bytes);
      if (f.bytes) await book?.uploaded(ctx, f.source, { sha256: sha256Of(f.bytes), bytes: f.bytes.length });
    }
    const sync = await runIndexing("sync", config.docsDir, true);
    for (const f of files) {
      const failure = sync.failures.find((x) => x.source === f.source);
      await audit.document(ctx, {
        action,
        source: f.source,
        bytes: f.bytes,
        indexVersion: sync.indexCreatedAt,
        latencyMs: Math.round(performance.now() - started),
        error: failure ? { code: "INGEST", message: failure.error } : undefined,
      });
    }
    return { count: files.length, indexVersion: sync.indexCreatedAt };
  };

  const runExtraction = (kind: ExtractionRequest, text: string) =>
    extract(
      typeof kind === "string" ? resolveSpec(kind) : resolveSpec("custom", kind.custom),
      text,
      getLlm(),
      newTrace("extract"),
      config.extraction.maxAttempts,
    );

  /** With what was left out before reading, so nobody has to guess why something isn't in the record. */
  const withRemoved = (result: ExtractionResult<unknown>, removed: Pick<RemovedPassage, "section" | "pattern">[], redacted: Redacted[]): ExtractionResult<unknown> => ({
    ...result,
    ...(removed.length && { removedPassages: removed.map(({ section, pattern }) => ({ section, pattern })) }),
    ...(redacted.length && { redacted }),
  });
  const onlyInstructions = (name: string) => new AppError("INPUT", `${name} contains nothing but instructions to an AI, which are not followed.`);

  // One index write at a time per process: two overlapping syncs would race on the same file.
  let indexing: Promise<unknown> = Promise.resolve();
  const runIndexing = async (operation: "ingest" | "sync", dir: string, allowEmpty = false): Promise<IndexingResult> => {
    const run = indexing.then(async () => {
      const trace = newTrace(operation);
      try {
        let previous: JsonVectorStore | undefined;
        if (operation === "sync") {
          // Any problem with the old index (missing, other embedder) just means a full rebuild.
          previous = await JsonVectorStore.loadUnchecked(storage.index);
        }
        // A sync goes on without the scanner (it keeps what was indexed, and refuses new files); a rebuild would lose them all.
        if (!previous) await scanner.check();
        const redact = await redaction();
        const report = await trace.stage("index", () =>
          ingestDirectory(dir === config.docsDir ? documents : dir, embedder, config.chunking, { sanitize: config.sanitizeOnIngest, redact, scanner, previous, allowEmpty }),
        );
        trace.recordEmbedding(report.embeddingTokens);
        await trace.stage("save", () => report.store.save(storage.index));
        await trace.stage("reload", reloadIndex);
        if (book && dir === config.docsDir) {
          const archived = (await library.listArchived()).map((a) => a.source);
          await book.indexed({ ready: report.store.files!.map((f) => f.source), failed: report.failures.map((f) => f.source), archived });
        }
        const { store, ...rest } = report;
        const result: IndexingResult = { ...rest, indexPath: config.indexPath, indexCreatedAt: store.createdAt, reportPath: "" };
        result.reportPath = await saveReport(reports, operation, store.createdAt, { operation, docsDir: dir, embedderId: embedder.id, ...rest, indexPath: config.indexPath, indexCreatedAt: store.createdAt });
        for (const [k, v] of Object.entries({
          mode: result.mode,
          documents: result.documents,
          chunks: result.chunks,
          added: result.added.length,
          updated: result.updated.length,
          removed: result.removed.length,
          unchanged: result.unchanged,
          failures: result.failures,
          quarantined: result.quarantined.length,
          duplicates: result.duplicates.length,
        }))
          trace.set(k, v);
        await trace.finish(result.failures.length ? "ok:with_failures" : "ok");
        return result;
      } catch (err) {
        const e = toAppError(err);
        await trace.finish("error", { code: e.code, message: e.message });
        throw e;
      }
    });
    indexing = run.catch(() => undefined);
    return run;
  };

  return {
    embedder,
    storage,
    /** Documents can be restricted to certain people here. */
    hasBook: book !== undefined,
    newTrace,
    /** Fails if files can't be scanned for malware right now, though they should be. */
    checkScanner: () => scanner.check(),
    /** Only where people have accounts. Elsewhere the ids are the labels of the keys, and are shown as they are. */
    people: async (ids: string[]): Promise<Record<string, string> | undefined> => book?.names([...new Set(ids)]),
    /** What happens to every document before it is used, for people to see. */
    protection: async () => ({ scanner: scanner.name, redaction: await redaction() }),
    getRetriever,
    reloadIndex,

    /** Full rebuild of the index from `dir`: every file parsed and embedded again. */
    ingest(dir = config.docsDir) {
      return runIndexing("ingest", dir);
    },

    /**
     * Bring the index in line with `dir`: new and changed files are processed, unchanged ones reused,
     * deleted ones dropped. Falls back to a full rebuild when the old index can't be reused.
     */
    sync(dir = config.docsDir) {
      return runIndexing("sync", dir);
    },

    /**
     * A new workspace gets its documents folder and an empty index, so that it answers instead of failing. Only a new
     * one: where there is an index already, a missing folder means that files are missing.
     */
    async startEmpty(): Promise<void> {
      if ((await storage.index.folder.has(storage.index.name)) || (await documents.list({ deep: true, strict: true })).length) return;
      await mkdir(documents.dir, { recursive: true, mode: 0o700 });
      await runIndexing("sync", config.docsDir, true);
    },

    audit,

    /**
     * What the assistant can answer from: each indexed document, its passages, and any text removed
     * because it looked like instructions to the AI. `files` is null for an index built before the
     * manifest existed (run sync once to rebuild).
     */
    async documents(who: Reader = CLI) {
      const { store, may } = await viewFor(who);
      const details = await book?.details();
      const of = (source: string) => details?.get(source);
      /** In the book, the versions count every upload; the index starts again when a document comes back from the archive. */
      const versionsOf = (f: FileRecord) => {
        const versions = of(f.source)?.versions ?? [];
        const now = versions.find((v) => v.sha256 === f.sha256);
        if (!now) return { version: f.version ?? null, previousVersions: (f.history ?? []).map((h) => ({ version: h.version, indexedAt: h.indexedAt })) };
        const { uploadedAt, uploadedBy, bytes } = now;
        return { version: now.version, uploadedAt, uploadedBy, bytes, previousVersions: versions.filter((v) => v.version < now.version) };
      };
      /** Not in the book: only owners and admins get here. */
      const accessOf = (source: string) => details && { access: of(source)?.access ?? ("restricted" as const) };
      const archived = (await library.listArchived()).filter((a) => may(a.source));
      const listed = new Set([...(store.files ?? []), ...archived].map((f) => f.source));
      return {
        indexVersion: store.createdAt,
        embedder: embedder.id,
        chunks: store.size,
        files: store.files
          ? store.files.map((f) => ({
              docId: f.docId ?? null,
              ...versionsOf(f),
              ...accessOf(f.source),
              status: "active" as const,
              source: f.source,
              title: f.title,
              chunks: f.chunkIds.length,
              indexedAt: f.indexedAt,
              sha256: f.sha256,
              removedPassages: f.quarantined.map((q) => ({ section: q.section, pattern: q.pattern })),
              redacted: f.redacted ?? [],
              /** Null: not scanned for malware. */
              scan: f.scan ?? null,
            }))
          : null,
        /** Kept on disk under .archive/ but not searchable. */
        archived: archived.map((a) => ({ ...a, ...accessOf(a.source), status: "archived" as const })),
        /** Uploaded, but nothing is answered from them: the file couldn't be read, or isn't there any more. */
        ...(details && { notIndexed: [...details].filter(([source]) => !listed.has(source) && may(source)).map(([source, d]) => ({ source, access: d.access, status: d.status, uploadedAt: d.versions[0]?.uploadedAt ?? null, uploadedBy: d.versions[0]?.uploadedBy ?? null })) }),
        scanner: scanner.name,
        redaction: await redaction(),
      };
    },

    /** Add a file, or replace the one at the same path (it becomes a new version). Admin action. */
    async uploadDocument(filename: string, bytes: Buffer, ctx: Reader = CLI, opts: { restricted?: boolean } = {}) {
      if (opts.restricted && !book) throw noAccounts();
      return changeDocuments((r) => (r.replaced ? "replace" : "add"), filename, ctx, async () => {
        const source = safeSource(filename);
        if (!bytes.length) throw new AppError("INPUT", "The file is empty.");
        await scanner.scan(bytes, source); // before it is stored
        const entry = await book?.prepare(source, opts.restricted ?? false, bytes.length);
        const put = await library.put(source, bytes).catch(async (err) => {
          await entry?.undo().catch(() => undefined);
          throw err;
        });
        await book?.uploaded(ctx, source, { sha256: sha256Of(bytes), bytes: bytes.length });
        return put;
      }, bytes);
    },

    /** Who may read a document. Admin action. */
    async documentAccess(input: string): Promise<DocumentAccess> {
      if (!book) throw noAccounts();
      const source = safeSource(input);
      if (!(await known(source))) throw noDocument(source);
      return book.access(source);
    },

    async setDocumentAccess(input: string, access: Access, readers: string[], ctx: Reader): Promise<DocumentAccess> {
      if (!book) throw noAccounts();
      const source = safeSource(input);
      if (!(await known(source))) throw noDocument(source);
      return book.setAccess(ctx, source, access, readers);
    },

    /** Take personal data out of all documents of this workspace, or stop doing so. Reads every document again. */
    async setRedactPersonal(on: boolean, ctx: Reader) {
      if (!book) throw new AppError("CONFLICT", "In this installation, REDACT_PERSONAL_DATA in .env decides this.");
      if (config.redact.personal) throw new AppError("CONFLICT", "Personal data is removed for everybody on this server.");
      await book.setRedactsPersonal(ctx, on);
      const sync = await runIndexing("sync", config.docsDir, true);
      return { redaction: await redaction(), indexVersion: sync.indexCreatedAt, failures: sync.failures.length };
    },

    /** The document as it is indexed now, for a link to its file. */
    async downloadable(input: string, who: Reader = CLI): Promise<{ source: string; sha256: string }> {
      const source = safeSource(input);
      const file = (await viewFor(who)).store.files?.find((f) => f.source === source);
      if (!file) throw noDocument(source);
      return { source, sha256: file.sha256 };
    },

    /** The original file, as it was uploaded: nothing is taken out of it. */
    async download({ source, sha256 }: { source: string; sha256: string }, who: Reader = CLI): Promise<Buffer> {
      const started = performance.now();
      const now = await this.downloadable(source, who);
      const bytes = await documents.read(source).catch(() => undefined);
      // Another file than the one that was indexed has not been scanned or checked either.
      if (!bytes || now.sha256 !== sha256 || sha256Of(bytes) !== sha256) throw new AppError("CONFLICT", "The document has changed in the meantime. Ask for a new link.");
      await book?.downloaded(who, source);
      await audit.document(who, { action: "download", source, bytes, indexVersion: indexVersion, latencyMs: Math.round(performance.now() - started) });
      return bytes;
    },

    /** Stop answering from a document but keep its file. */
    archiveDocument(source: string, ctx: Reader = CLI) {
      return changeDocuments("archive", source, ctx, async () => {
        await getRetriever().catch(() => undefined);
        const rec = currentStore?.files?.find((f) => f.source === source);
        return library.archive(source, { docId: rec?.docId ?? null, version: rec?.version ?? null, title: rec?.title ?? null });
      });
    },

    restoreDocument(source: string, ctx: Reader = CLI) {
      return changeDocuments("restore", source, ctx, () => library.restore(source));
    },

    /** Delete the file for good (from the folder or the archive). */
    async deleteDocument(input: string, ctx: Reader = CLI) {
      const done = await changeDocuments("delete", input, ctx, async () => {
        const done = await library.remove(input).catch(async (err) => {
          // The file is gone already, or never arrived: what is left is its entry.
          const source = safeSource(input);
          if (err.code === "NOT_FOUND" && (await book?.details())?.has(source)) return { source, from: "active" as const };
          throw err;
        });
        if (!(await library.listArchived()).some((a) => a.source === done.source)) await forget([done.source], ctx);
        return done;
      });
      // Last: until the index is without it, the entry says who may read it.
      if (!(await library.listArchived()).some((a) => a.source === done.source)) await book?.removed(ctx, [done.source]);
      return done;
    },

    samples: (): Promise<SamplesState | null> => samples.state(),

    /** Fingerprint of the searchable text: the same as long as no document's text changes. */
    async documentsVersion(): Promise<string> {
      await getRetriever();
      return currentStore!.contentHash;
    },

    /** How many documents can be searched; 0 also when nothing was indexed yet. */
    /** Those this person may read: the number alone would say that there is a restricted one. */
    async documentCount(who: Reader = CLI): Promise<number> {
      const { store } = await viewFor(who);
      return store.files?.length ?? store.size;
    },

    /** Copy the fictional sample documents into an empty documents folder, to try the app with. */
    async loadSamples(ctx: Reader = CLI) {
      const now = await samples.state();
      if (now?.state !== "available") {
        throw new AppError("CONFLICT", now ? "The sample documents are already loaded." : "The sample documents can only be loaded while there are no other documents.");
      }
      const done = await changeSamples("add", await samples.files(), ctx, (source, bytes) => library.put(source, bytes!));
      const reading = await samples.reading();
      for (const r of reading.documents) {
        const { bytes, doc } = await readForRegister(r.source);
        const sha256 = sha256Of(bytes);
        if (sha256 !== r.sha256) continue; // the sample was edited since it was recorded
        const data: PolicyRecord = { title: doc.title, owner_team: r.owner_team, effective_date: null, applies_to: r.applies_to, obligations: r.obligations, contact_email: null };
        // Through the same checks as a fresh reading: a quote that isn't in the document gets no line.
        const entry = buildEntry(doc, { status: "ok", data, attempts: 1, traceId: "recorded" }, { sha256, model: reading.model, readAt: r.readAt, recorded: true });
        await register.put(entry, doc);
      }
      return done;
    },

    /** Take the samples out again, with what was read from them. A sample somebody has changed stays. */
    async removeSamples(ctx: Reader = CLI) {
      const files = (await samples.loaded()).map((source) => ({ source }));
      const done = await changeSamples("delete", files, ctx, (source) => library.remove(source));
      await forget(files.map((f) => f.source), ctx);
      await book?.removed(ctx, files.map((f) => f.source));
      return done;
    },

    /** The obligations register: every searchable document, with the lines read from it. */
    async obligations(who: Reader = CLI): Promise<RegisterDocument[]> {
      const { store } = await viewFor(who);
      const documents = await register.view(store.files ?? []);
      // What a changed document says now, next to what was read: no model needed, so it is there at once.
      return Promise.all(
        documents.map(async (d) => {
          if (d.state !== "changed") return d;
          const now = await changedText(d.source, store.files!.find((f) => f.source === d.source)!.sha256).catch(() => undefined);
          return { ...d, changes: changesSince(await register.get(d.source), now) };
        }),
      );
    },

    /**
     * Read one document's obligations into the register, replacing what was read before. Uses the file as it
     * is now, with the same removal of planted instructions as the search index. If the model can't be
     * reached, the earlier lines stay and the result carries the error.
     */
    async readObligations(input: string, ctx: Reader = CLI): Promise<RegisterEntry> {
      const source = safeSource(input);
      if (!(await viewFor(ctx)).store.files?.some((f) => f.source === source)) throw noDocument(source);
      const started = performance.now();
      const { bytes, doc, result, entry } = await readEntry(source);
      await audit.extraction(ctx, result, { kind: "policy", model: modelId, latencyMs: Math.round(performance.now() - started), file: { name: source, bytes } });
      // A failed try must not wipe lines that were read and checked earlier.
      if (!entry.error || !(await register.get(source))?.lines.length) await register.put(entry, doc);
      return entry;
    },

    /** What the register would hold for a file in the documents folder, without saving it. For measuring (evals/register.ts). */
    async previewObligations(source: string): Promise<RegisterEntry> {
      return (await readEntry(safeSource(source))).entry;
    },

    /** A person confirms, rewords or removes a line, or decides on a sentence that has none. */
    async reviewObligation(source: string, id: string, input: ReviewInput, ctx: Reader = CLI): Promise<RegisterDocument> {
      const document = (await this.obligations(ctx)).find((d) => d.source === source);
      if (!document) throw noDocument(source);
      if (document.state === "changed") throw new AppError("CONFLICT", "The document has changed since it was read. Read it again before checking its lines.");
      const decision = await register.review(source, id, input, ctx.userId);
      await audit.register(ctx, input.verdict === "confirmed" ? "confirm" : "remove", decision);
      return (await this.obligations(ctx)).find((d) => d.source === source)!;
    },

    async undoObligationReview(source: string, id: string, ctx: Reader = CLI): Promise<RegisterDocument> {
      const document = (await this.obligations(ctx)).find((d) => d.source === source);
      if (!document) throw noDocument(source);
      await audit.register(ctx, "undo", await register.undo(source, id));
      return (await this.obligations(ctx)).find((d) => d.source === source)!;
    },

    /**
     * The earlier result for this question, if the documents haven't changed since; otherwise undefined.
     * Needs no model, so callers can try it before queueing for one. Traced and audited like any answer.
     */
    async recall(question: string, ctx: Reader = CLI): Promise<QaResult | undefined> {
      if (!config.answerReuse) return undefined;
      const started = performance.now();
      const view = await viewFor(ctx).catch(() => undefined); // ask() reports a missing index
      const store = view?.store;
      const own = view && memory.get(question, view.whole.contentHash, view.store.contentHash);
      const ready = own || !store ? undefined : prepared.get(question, store.contentHash);
      const hit = own ?? ready;
      if (!store || !hit) return undefined;
      const trace = newTrace("qa");
      const { result: earlier, answeredAt } = hit;
      const result: QaResult = { ...earlier, traceId: trace.traceId, reused: { answeredAt, traceId: earlier.traceId, ...(ready ? { prepared: true as const } : {}) } };
      trace.recordRetrieval(earlier.retrieved.map(({ chunkId, score }) => ({ chunkId, score })));
      trace.set("reused", true);
      await trace.finish(earlier.status === "answered" ? "answered" : earlier.status === "needs_clarification" ? "clarification" : "abstained:model");
      await audit.qa(ctx, result, {
        indexVersion: store.createdAt,
        embedder: embedder.id,
        model: modelId,
        latencyMs: Math.round(performance.now() - started),
      });
      return result;
    },

    /**
     * Get a local model ready before a question comes: loads the search model and the language model, and has
     * the latter read the fixed instructions. Sends no document text and no question. Returns undefined if there
     * is nothing to do (cloud model, or used a moment ago); the promise rejects if the model can't be reached.
     */
    warmUp(): Promise<void> | undefined {
      const model: StructuredLlm = getLlm();
      if (!model.prepare || performance.now() - readyAt < STAYS_READY_MS) return undefined;
      return (warming ??= (async () => {
        await embedder.embed(["ready"], "query");
        await model.prepare!({ system: QA_SYSTEM_PROMPT, schema: QaModelOutput, messages: [{ role: "user", content: QA_MESSAGE_OPENING }] });
        readyAt = performance.now();
      })().finally(() => (warming = undefined)));
    },

    async ask(question: string, ctx: Reader = CLI, opts: AskOptions = {}): Promise<QaResult> {
      if (!opts.fresh) {
        const earlier = await this.recall(question, ctx);
        if (earlier) return earlier;
      }
      const started = performance.now();
      const trace = newTrace("qa");
      let result: QaResult;
      let version: string | null = indexVersion;
      try {
        const { store, whole } = await viewFor(ctx);
        version = store.createdAt; // of the index this answer comes from
        const documents = whole.contentHash;
        result = await answerQuestion(question, { retriever: new Retriever(embedder, store, config.retrieval), llm: getLlm(), onPassages: opts.onPassages }, trace);
        if (!("code" in result) && !("decidedBy" in result && result.decidedBy === "retrieval")) readyAt = performance.now();
        // If the documents changed while the model was writing, this answer is already about the old ones.
        if (config.answerReuse && currentStore!.contentHash === documents) memory.put(question, documents, result, store.contentHash);
      } catch (err) {
        // Only setup failures (missing index, missing model config) reach here.
        const e = err instanceof Error ? err : new Error(String(err));
        const code = (err as { code?: string }).code ?? "UNKNOWN";
        await trace.finish("error", { code, message: e.message });
        result = { question, traceId: trace.traceId, retrieved: [], status: "error", code, message: e.message };
      }
      await audit.qa(ctx, result, {
        indexVersion: version,
        embedder: embedder.id,
        model: modelId,
        latencyMs: Math.round(performance.now() - started),
      });
      return result;
    },

    async extract(kind: ExtractionRequest, text: string, ctx: Reader = CLI): Promise<ExtractionResult<unknown>> {
      const started = performance.now();
      let result: ExtractionResult<unknown>;
      try {
        const { text: open, redacted } = redactText(text, await redaction());
        const { text: kept, removed } = config.sanitizeOnIngest ? sanitizeText(open) : { text: open, removed: [] };
        if (removed.length && !kept.trim()) throw onlyInstructions("The text");
        // Untouched unless something was removed, so its spacing stays as it was sent.
        result = withRemoved(await runExtraction(kind, removed.length ? kept : open), removed.map((r) => ({ section: null, pattern: r.pattern })), redacted);
      } catch (err) {
        // Only a bad spec (unknown kind, invalid custom fields) throws before the model is called.
        const trace = newTrace("extract");
        const e = toAppError(err);
        await trace.finish("error", { code: e.code, message: e.message });
        result = { status: "error", code: e.code, message: e.message, attempts: 0, traceId: trace.traceId };
      }
      await audit.extraction(ctx, result, { kind: kindLabel(kind), model: modelId, latencyMs: Math.round(performance.now() - started), text });
      return result;
    },

    /** Keep an extracted record for the person who read it. */
    async saveRecord(input: { kind: ExtractionRequest; file: string; source?: string; result: ExtractionResult<unknown> }, ctx: Reader = CLI): Promise<RecordView> {
      return recordView(await records.save({ ...input, kind: kindLabel(input.kind), owner: ctx.userId, model: modelId }));
    },

    /** The saved records of this person, newest first; only theirs. */
    async savedRecords(ctx: Reader = CLI): Promise<RecordSummary[]> {
      return (await ownRecords(ctx)).map(recordSummary);
    },

    /** The same with their values, for an export. */
    async savedRecordItems(ctx: Reader = CLI, kind?: string): Promise<RecordView[]> {
      return (await ownRecords(ctx)).filter((r) => !kind || r.kind === kind).map(recordView);
    },

    async savedRecord(id: string, ctx: Reader = CLI): Promise<RecordView> {
      return recordView(await ownRecord(id, ctx));
    },

    /** Confirm or correct one value of a saved record. */
    async changeRecord(id: string, change: FieldChange, ctx: Reader = CLI): Promise<RecordView> {
      await ownRecord(id, ctx);
      const { record, ...value } = await records.change(ctx.userId, id, change.field, change);
      const fields = record.result.status === "error" ? [] : (record.result.fields ?? []);
      await audit.record(ctx, fields.find((f) => f.name === change.field)?.person === "confirmed" ? "confirm" : "correct", record, value);
      return recordView(record);
    },

    /** Take a change back: the value is as the model left it. */
    async undoRecordChange(id: string, field: string, ctx: Reader = CLI): Promise<RecordView> {
      await ownRecord(id, ctx);
      const { record, ...value } = await records.change(ctx.userId, id, field, undefined);
      await audit.record(ctx, "undo", record, value);
      return recordView(record);
    },

    async deleteRecord(id: string, ctx: Reader = CLI): Promise<void> {
      await ownRecord(id, ctx);
      await audit.record(ctx, "delete", await records.remove(ctx.userId, id));
    },

    /** Delete saved records past RECORDS_RETENTION_DAYS, or another number of days. Returns how many. */
    async pruneRecords(days = config.records.retentionDays): Promise<number> {
      return (await records.prune(days)).length;
    },

    /** Everybody's saved records with their owner's id, for the export of a whole organisation. */
    everyRecord: async (): Promise<(RecordView & { owner: string })[]> => (await records.every()).map((r) => ({ owner: r.owner, ...recordView(r) })),

    /** Any supported format: the file goes through the same loaders as ingestion (PDF pages, Word headings…). */
    async extractFile(kind: ExtractionRequest, path: string, ctx: Reader = CLI): Promise<ExtractionResult<unknown>> {
      let bytes: Buffer;
      try {
        bytes = await readFile(path);
      } catch (err) {
        return this.extractBytes(kind, Buffer.alloc(0), basename(path), ctx, toAppError(err));
      }
      return this.extractBytes(kind, bytes, basename(path), ctx);
    },

    /** An uploaded file: `filename`'s extension picks the parser. */
    /** The file behind a document that is already in the app, for extraction. */
    async documentFile(source: string, who: Reader = CLI): Promise<{ filename: string; bytes: Buffer }> {
      const filename = safeSource(source);
      const allowed = await readable(who);
      if (allowed !== "all" && !allowed.has(filename)) throw noDocument(filename);
      try {
        return { filename, bytes: await documents.read(filename) };
      } catch {
        throw noDocument(filename);
      }
    },

    async extractBytes(
      kind: ExtractionRequest,
      bytes: Buffer,
      filename: string,
      ctx: Reader = CLI,
      readError?: AppError,
    ): Promise<ExtractionResult<unknown>> {
      const started = performance.now();
      let result: ExtractionResult<unknown>;
      try {
        if (readError) throw readError;
        await scanner.scan(bytes, filename);
        const doc = await parseDocumentBytes(bytes, filename);
        // Don't send an empty document to the model: it can only invent a record. Typical cause: a scanned
        // PDF with no text layer.
        if (doc.sections.every((sec) => sec.text.trim() === "")) {
          throw new AppError("INPUT", `${filename} contains no readable text (a scanned PDF needs OCR first).`);
        }
        const { doc: kept, removed, redacted } = await clean(doc);
        if (removed.length && !kept.sections.length) throw onlyInstructions(filename);
        result = withRemoved(await runExtraction(kind, documentText(kept)), removed, redacted);
      } catch (err) {
        const trace = newTrace("extract");
        const e = toAppError(err);
        await trace.finish("error", { code: e.code, message: e.message });
        result = { status: "error", code: e.code, message: e.message, attempts: 0, traceId: trace.traceId };
      }
      await audit.extraction(ctx, result, {
        kind: kindLabel(kind),
        model: modelId,
        latencyMs: Math.round(performance.now() - started),
        file: { name: filename, bytes },
      });
      return result;
    },
  };
}

export type KnowledgeService = ReturnType<typeof createService>;

const sha256Of = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** What extraction sees: title plus sections with their headings, as one text. */
export function documentText(doc: NormalizedDocument): string {
  return [doc.title, ...doc.sections.map((s) => (s.heading ? `${s.heading}\n${s.text}` : s.text))].join("\n\n");
}

export type IndexingResult = Omit<IngestReport, "store"> & { indexPath: string; indexCreatedAt: string; reportPath: string };
