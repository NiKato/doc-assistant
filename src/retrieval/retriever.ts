import type { Embedder } from "../embeddings/embedder";
import type { VectorStore } from "../store/vectorStore";
import type { RetrievalHit } from "../types";

export interface RetrievalResult {
  hits: RetrievalHit[];
  topScore: number;
  /** False when the best hit is below the gate: answer without spending an LLM call. */
  sufficient: boolean;
  embeddingTokens: number;
}

export class Retriever {
  constructor(
    private readonly embedder: Embedder,
    private readonly store: VectorStore,
    private readonly opts: { topK: number; minScore: number | undefined },
  ) {}

  get minScore(): number {
    return this.opts.minScore ?? this.embedder.defaultMinScore;
  }

  async retrieve(query: string, topK = this.opts.topK): Promise<RetrievalResult> {
    const { vectors, tokens } = await this.embedder.embed([query], "query");
    const hits = this.store.search(vectors[0]!, topK);
    const topScore = hits[0]?.score ?? 0;
    return { hits, topScore, sufficient: topScore >= this.minScore, embeddingTokens: tokens };
  }
}
