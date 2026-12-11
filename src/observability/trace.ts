import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Pricing } from "../config";
import { addUsage, emptyUsage, type TokenUsage } from "../types";
import { estimateCostUsd } from "./cost";

export interface TraceRecord {
  traceId: string;
  operation: string;
  startedAt: string;
  totalMs: number;
  stages: Record<string, number>;
  usage: TokenUsage;
  embeddingTokens: number;
  llmCalls: number;
  estCostUsd: number | null;
  retrieval: { chunkId: string; score: number }[] | undefined;
  outcome: string;
  error: { code: string; message: string } | undefined;
  attributes: Record<string, unknown>;
}

export interface TraceSink {
  write(record: TraceRecord): Promise<void>;
}

/** Appends one JSON object per line. Greppable, `jq`-able, trivially shipped to a log pipeline. */
export class JsonlTraceSink implements TraceSink {
  constructor(private readonly path: string) {}
  async write(record: TraceRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(record)}\n`, "utf8");
  }
}

export class MemoryTraceSink implements TraceSink {
  readonly records: TraceRecord[] = [];
  async write(record: TraceRecord): Promise<void> {
    this.records.push(record);
  }
}

/**
 * A per-request trace: stage timings, token usage, retrieval hits, outcome.
 * Deliberately tiny; swap the sink for OpenTelemetry when you have a backend.
 */
export class Trace {
  readonly traceId = randomUUID();
  private readonly start = performance.now();
  private readonly startedAt = new Date().toISOString();
  private readonly stages: Record<string, number> = {};
  private usage: TokenUsage = emptyUsage();
  private embeddingTokens = 0;
  private llmCalls = 0;
  private retrieval: TraceRecord["retrieval"];
  private readonly attributes: Record<string, unknown> = {};

  constructor(
    readonly operation: string,
    private readonly sink: TraceSink,
    private readonly pricing: Pricing | undefined,
  ) {}

  async stage<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      this.stages[name] = Math.round((this.stages[name] ?? 0) + performance.now() - t0);
    }
  }

  recordLlm(usage: TokenUsage): void {
    this.usage = addUsage(this.usage, usage);
    this.llmCalls += 1;
  }

  recordEmbedding(tokens: number): void {
    this.embeddingTokens += tokens;
  }

  recordRetrieval(hits: { chunkId: string; score: number }[]): void {
    this.retrieval = hits;
  }

  set(key: string, value: unknown): void {
    this.attributes[key] = value;
  }

  async finish(outcome: string, error?: { code: string; message: string }): Promise<TraceRecord> {
    const record: TraceRecord = {
      traceId: this.traceId,
      operation: this.operation,
      startedAt: this.startedAt,
      totalMs: Math.round(performance.now() - this.start),
      stages: { ...this.stages },
      usage: this.usage,
      embeddingTokens: this.embeddingTokens,
      llmCalls: this.llmCalls,
      estCostUsd: estimateCostUsd(this.usage, this.embeddingTokens, this.pricing),
      retrieval: this.retrieval,
      outcome,
      error,
      attributes: { ...this.attributes },
    };
    try {
      await this.sink.write(record);
    } catch (err) {
      // Logging must never break a user request.
      process.stderr.write(`[trace] failed to write trace: ${String(err)}\n`);
    }
    return record;
  }
}
