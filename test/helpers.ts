import type { z } from "zod";
import { LocalHashEmbedder } from "../src/embeddings/local";
import { chunkDocument, embeddingText } from "../src/ingest/chunker";
import { parseDocument } from "../src/ingest/loaders";
import type { StructuredLlm, StructuredRequest, StructuredResponse } from "../src/llm/structuredLlm";
import { MemoryTraceSink, Trace } from "../src/observability/trace";
import { Retriever } from "../src/retrieval/retriever";
import { JsonVectorStore } from "../src/store/vectorStore";
import { emptyUsage } from "../src/types";

/** Scripted LLM: returns queued outputs in order and records every request. */
export class FakeLlm implements StructuredLlm {
  readonly model = "fake-model";
  readonly requests: StructuredRequest<z.ZodType>[] = [];
  constructor(private readonly outputs: unknown[]) {}
  async generate<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    this.requests.push(req);
    const next = this.outputs.shift();
    if (next instanceof Error) throw next;
    if (next === undefined) throw new Error("FakeLlm: no scripted output left");
    return {
      data: req.schema.parse(next) as z.infer<S>,
      rawText: JSON.stringify(next),
      usage: { ...emptyUsage(), inputTokens: 100, outputTokens: 20 },
      model: this.model,
      servedByFallback: false,
    };
  }
}

export const newTrace = (op = "test") => {
  const sink = new MemoryTraceSink();
  return { sink, trace: new Trace(op, sink, { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: undefined, cacheWritePerMTok: undefined, embeddingPerMTok: undefined }) };
};

export const SAMPLE_MD = `# Time Off

## Vacation

Full-time employees receive 22 days of paid vacation per calendar year.

## Parental leave

Parents receive 16 weeks of fully paid parental leave.
`;

export async function buildRetriever(md = SAMPLE_MD, minScore?: number) {
  const embedder = new LocalHashEmbedder();
  const chunks = chunkDocument(parseDocument(md, "handbook/time-off.md", "markdown"), { maxChars: 500, overlapChars: 50 });
  const { vectors } = await embedder.embed(chunks.map(embeddingText));
  const store = JsonVectorStore.build(embedder.id, chunks.map((chunk, i) => ({ chunk, vector: vectors[i]! })));
  return { retriever: new Retriever(embedder, store, { topK: 3, minScore }), chunks, store, embedder };
}
