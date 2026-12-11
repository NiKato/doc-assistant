import { AppError } from "../errors";
import { type EmbedKind, type EmbedResult, type Embedder, l2normalize } from "./embedder";

const ENDPOINT = "https://api.voyageai.com/v1/embeddings";
const BATCH_SIZE = 64;
const MAX_ATTEMPTS = 4;

interface VoyageResponse {
  data: { embedding: number[]; index: number }[];
  usage: { total_tokens: number };
}

/** Voyage AI embeddings over plain fetch (no SDK needed for one endpoint). Retries 429/5xx with backoff. */
export class VoyageEmbedder implements Embedder {
  readonly id: string;
  readonly defaultMinScore = 0.3;

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly timeoutMs = 30_000,
  ) {
    this.id = `voyage:${model}`;
  }

  async embed(texts: string[], kind: EmbedKind): Promise<EmbedResult> {
    const vectors: number[][] = [];
    let tokens = 0;
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const batch = texts.slice(i, i + BATCH_SIZE);
      const res = await this.request(batch, kind);
      const ordered = [...res.data].sort((a, b) => a.index - b.index);
      if (ordered.length !== batch.length) {
        throw new AppError("EMBEDDING_API", `Voyage returned ${ordered.length} embeddings for ${batch.length} inputs`);
      }
      vectors.push(...ordered.map((d) => l2normalize(d.embedding)));
      tokens += res.usage.total_tokens;
    }
    return { vectors, tokens };
  }

  private async request(input: string[], kind: EmbedKind): Promise<VoyageResponse> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const res = await fetch(ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify({ input, model: this.model, input_type: kind }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.ok) return (await res.json()) as VoyageResponse;
        const body = await res.text();
        const retryable = res.status === 429 || res.status >= 500;
        lastError = new AppError("EMBEDDING_API", `Voyage HTTP ${res.status}: ${body.slice(0, 300)}`, {
          details: { status: res.status },
        });
        if (!retryable) throw lastError;
      } catch (err) {
        if (err instanceof AppError && !isRetryable(err)) throw err;
        lastError = err;
      }
      if (attempt < MAX_ATTEMPTS) await sleep(500 * 2 ** (attempt - 1) + Math.random() * 250);
    }
    throw lastError instanceof AppError
      ? lastError
      : new AppError("EMBEDDING_API", `Voyage request failed: ${String(lastError)}`, { cause: lastError });
  }
}

function isRetryable(err: AppError): boolean {
  const status = err.details?.["status"];
  return typeof status !== "number" || status === 429 || status >= 500;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
