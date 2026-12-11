// Public library surface. Framework-free: embed in an API route, worker, or CLI.
export { loadConfig, type AppConfig } from "./config";
export { AppError, type ErrorCode } from "./errors";
export { createService, createEmbedder, type KnowledgeService } from "./service";
export type { QaResult, VerifiedCitation } from "./qa/schema";
export type { ExtractionResult } from "./extraction/extract";
export { extractionSpecs, type ExtractionKind, type PolicyRecord } from "./extraction/schemas";
export type { Embedder } from "./embeddings/embedder";
export type { StructuredLlm } from "./llm/structuredLlm";
export type { TraceRecord, TraceSink } from "./observability/trace";
