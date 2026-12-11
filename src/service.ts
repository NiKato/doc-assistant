import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { AppConfig } from "./config";
import type { Embedder } from "./embeddings/embedder";
import { LocalHashEmbedder } from "./embeddings/local";
import { VoyageEmbedder } from "./embeddings/voyage";
import { extract, type ExtractionResult } from "./extraction/extract";
import { AppError, toAppError } from "./errors";
import { type ExtractionKind, extractionSpecs } from "./extraction/schemas";
import { type IngestReport, ingestDirectory } from "./ingest/ingest";
import { parseDocumentBytes } from "./ingest/loaders";
import { type AuditContext, AuditLog, type AuditSink, DailyJsonlAuditSink } from "./observability/audit";
import type { NormalizedDocument } from "./types";
import { AnthropicStructuredLlm } from "./llm/anthropic";
import { OllamaStructuredLlm } from "./llm/ollama";
import type { StructuredLlm } from "./llm/structuredLlm";
import { JsonlTraceSink, Trace, type TraceSink } from "./observability/trace";
import { answerQuestion } from "./qa/answer";
import type { QaResult } from "./qa/schema";
import { Retriever } from "./retrieval/retriever";
import { JsonVectorStore } from "./store/vectorStore";
import { OllamaEmbedder } from "./embeddings/ollama";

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

export interface ServiceOverrides {
  embedder?: Embedder;
  llm?: StructuredLlm;
  sink?: TraceSink;
  audit?: AuditSink;
}

/** Callers that don't say who they are (scripts, tests) are recorded as "cli". */
const CLI: AuditContext = { userId: "cli" };

/**
 * Composition root: the only place that wires concrete implementations together.
 * An HTTP handler, a queue worker or a Next.js route would call these same methods.
 */
export function createService(config: AppConfig, overrides: ServiceOverrides = {}) {
  const embedder = overrides.embedder ?? createEmbedder(config.embeddings);
  const sink = overrides.sink ?? new JsonlTraceSink(config.traceLogPath);
  let llm = overrides.llm;
  let retriever: Retriever | undefined;
  /** createdAt of the index behind `retriever`: recorded with each answer so it can be tied to a document set. */
  let indexVersion: string | null = null;
  /** The index behind `retriever`, for listing what the assistant knows. */
  let currentStore: JsonVectorStore | undefined;
  const audit = new AuditLog(config.audit, overrides.audit ?? new DailyJsonlAuditSink(config.audit.dir));
  const modelId = `${config.llm.provider}:${config.llm.model ?? "unknown"}`;

  const getLlm = () =>
    (llm ??= config.llm.provider === "ollama" ? new OllamaStructuredLlm(config.llm) : new AnthropicStructuredLlm(config.llm));
  const getRetriever = async () => {
    if (!retriever) {
      const store = await JsonVectorStore.load(config.indexPath, embedder.id);
      retriever = new Retriever(embedder, store, config.retrieval);
      indexVersion = store.createdAt;
      currentStore = store;
    }
    return retriever;
  };
  const newTrace = (op: string) => new Trace(op, sink, config.pricing);

  /**
   * Load the index from disk and swap it in. Requests already running keep the retriever they started
   * with; new ones see the new index. If loading fails, the current index stays in use.
   */
  const reloadIndex = async () => {
    const store = await JsonVectorStore.load(config.indexPath, embedder.id);
    retriever = new Retriever(embedder, store, config.retrieval);
    indexVersion = store.createdAt;
    currentStore = store;
    return { chunks: store.size, createdAt: store.createdAt };
  };

  const runExtraction = (kind: ExtractionKind, text: string) =>
    extract(extractionSpecs[kind], text, getLlm(), newTrace("extract"), config.extraction.maxAttempts);

  // One index write at a time per process: two overlapping syncs would race on the same file.
  let indexing: Promise<unknown> = Promise.resolve();
  const runIndexing = async (operation: "ingest" | "sync", dir: string): Promise<IndexingResult> => {
    const run = indexing.then(async () => {
      const trace = newTrace(operation);
      try {
        let previous: JsonVectorStore | undefined;
        if (operation === "sync") {
          // Any problem with the old index (missing, other embedder) just means a full rebuild.
          previous = await JsonVectorStore.loadUnchecked(config.indexPath);
        }
        const report = await trace.stage("index", () =>
          ingestDirectory(dir, embedder, config.chunking, { sanitize: config.sanitizeOnIngest, previous }),
        );
        trace.recordEmbedding(report.embeddingTokens);
        await trace.stage("save", () => report.store.save(config.indexPath));
        await trace.stage("reload", reloadIndex);
        const { store, ...rest } = report;
        const result: IndexingResult = { ...rest, indexPath: config.indexPath, indexCreatedAt: store.createdAt, reportPath: "" };
        result.reportPath = await saveIngestReport(config.ingestReportDir, operation, dir, embedder.id, result);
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
    newTrace,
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

    audit,

    /**
     * What the assistant can answer from: each indexed document, its passages, and any text removed
     * because it looked like instructions to the AI. `files` is null for an index built before the
     * manifest existed (run sync once to rebuild).
     */
    async documents() {
      await getRetriever();
      const store = currentStore!;
      return {
        indexVersion: store.createdAt,
        embedder: embedder.id,
        chunks: store.size,
        files: store.files
          ? store.files.map((f) => ({
              source: f.source,
              title: f.title,
              chunks: f.chunkIds.length,
              indexedAt: f.indexedAt,
              removedPassages: f.quarantined.map((q) => ({ section: q.section, pattern: q.pattern })),
            }))
          : null,
      };
    },

    async ask(question: string, ctx: AuditContext = CLI): Promise<QaResult> {
      const started = performance.now();
      const trace = newTrace("qa");
      let result: QaResult;
      let version: string | null = indexVersion;
      try {
        const r = await getRetriever();
        version = indexVersion; // read together with the retriever it belongs to
        result = await answerQuestion(question, { retriever: r, llm: getLlm() }, trace);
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

    async extract(kind: ExtractionKind, text: string, ctx: AuditContext = CLI): Promise<ExtractionResult<unknown>> {
      const started = performance.now();
      const result = await runExtraction(kind, text);
      await audit.extraction(ctx, result, { kind, model: modelId, latencyMs: Math.round(performance.now() - started), text });
      return result;
    },

    /** Any supported format: the file goes through the same loaders as ingestion (PDF pages, Word headings…). */
    async extractFile(kind: ExtractionKind, path: string, ctx: AuditContext = CLI): Promise<ExtractionResult<unknown>> {
      let bytes: Buffer;
      try {
        bytes = await readFile(path);
      } catch (err) {
        return this.extractBytes(kind, Buffer.alloc(0), basename(path), ctx, toAppError(err));
      }
      return this.extractBytes(kind, bytes, basename(path), ctx);
    },

    /** An uploaded file: `filename`'s extension picks the parser. */
    async extractBytes(
      kind: ExtractionKind,
      bytes: Buffer,
      filename: string,
      ctx: AuditContext = CLI,
      readError?: AppError,
    ): Promise<ExtractionResult<unknown>> {
      const started = performance.now();
      let result: ExtractionResult<unknown>;
      try {
        if (readError) throw readError;
        const doc = await parseDocumentBytes(bytes, filename);
        // Don't send an empty document to the model: it can only invent a record. Typical cause: a scanned
        // PDF with no text layer.
        if (doc.sections.every((sec) => sec.text.trim() === "")) {
          throw new AppError("INPUT", `${filename} contains no readable text (a scanned PDF needs OCR first).`);
        }
        result = await runExtraction(kind, documentText(doc));
      } catch (err) {
        const trace = newTrace("extract");
        const e = toAppError(err);
        await trace.finish("error", { code: e.code, message: e.message });
        result = { status: "error", code: e.code, message: e.message, attempts: 0, traceId: trace.traceId };
      }
      await audit.extraction(ctx, result, {
        kind,
        model: modelId,
        latencyMs: Math.round(performance.now() - started),
        file: { name: filename, bytes },
      });
      return result;
    },
  };
}

export type KnowledgeService = ReturnType<typeof createService>;

/** What extraction sees: title plus sections with their headings, as one text. */
function documentText(doc: NormalizedDocument): string {
  return [doc.title, ...doc.sections.map((s) => (s.heading ? `${s.heading}\n${s.text}` : s.text))].join("\n\n");
}

export type IndexingResult = Omit<IngestReport, "store"> & { indexPath: string; indexCreatedAt: string; reportPath: string };

async function saveIngestReport(
  dir: string,
  operation: string,
  docsDir: string,
  embedderId: string,
  result: IndexingResult,
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${result.indexCreatedAt.replace(/[:.]/g, "-")}-${operation}.json`);
  const { reportPath: _, ...body } = result;
  await writeFile(path, JSON.stringify({ operation, docsDir, embedderId, ...body }, null, 2));
  return path;
}
