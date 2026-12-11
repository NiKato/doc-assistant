import { createHash } from "node:crypto";
import { AppError } from "../errors";
import { type EmbedKind, type EmbedResult, type Embedder, l2normalize } from "./embedder";

const BATCH_SIZE = 32;

export interface OllamaEmbedderOptions {
  host: string;
  model: string;
  timeoutMs: number;
  /** Some embedding models are trained with task prefixes (e.g. "search_query: "). Empty for models that aren't. */
  queryPrefix?: string;
  documentPrefix?: string;
  /** Retrieval gate default. Depends on the model's score distribution: tune it with `npm run eval -- --retrieval-only`. */
  minScore?: number;
}

interface OllamaEmbedResponse {
  embeddings: number[][];
  prompt_eval_count?: number;
}

/**
 * Embeddings from a local Ollama server (`/api/embed`). Document text never leaves the machine,
 * which is the point: it gives on-prem installs semantic search without a cloud API.
 */
export class OllamaEmbedder implements Embedder {
  readonly id: string;
  readonly defaultMinScore: number;
  private dimensions: number | undefined;

  constructor(private readonly opts: OllamaEmbedderOptions) {
    // Prefixes change the vectors, so they are part of the identity: an index built with different
    // prefixes must not be searched with these settings.
    const prefixes = `${opts.queryPrefix ?? ""}\u0000${opts.documentPrefix ?? ""}`;
    const suffix = prefixes === "\u0000" ? "" : `#${createHash("sha256").update(prefixes).digest("hex").slice(0, 8)}`;
    this.id = `ollama:${opts.model}${suffix}`;
    this.defaultMinScore = opts.minScore ?? 0.3;
  }

  async embed(texts: string[], kind: EmbedKind): Promise<EmbedResult> {
    const prefix = (kind === "query" ? this.opts.queryPrefix : this.opts.documentPrefix) ?? "";
    const vectors: number[][] = [];
    let tokens = 0;
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const batch = texts.slice(i, i + BATCH_SIZE).map((t) => prefix + t);
      const res = await this.request(batch);
      if (!Array.isArray(res.embeddings) || res.embeddings.length !== batch.length) {
        throw new AppError(
          "EMBEDDING_API",
          `Ollama returned ${res.embeddings?.length ?? 0} embeddings for ${batch.length} inputs`,
        );
      }
      for (const v of res.embeddings) {
        // A model swap behind the same name would silently corrupt search: fail loudly instead.
        this.dimensions ??= v.length;
        if (v.length !== this.dimensions) {
          throw new AppError("EMBEDDING_API", `Ollama embedding size changed from ${this.dimensions} to ${v.length}`);
        }
        vectors.push(l2normalize(v));
      }
      tokens += res.prompt_eval_count ?? 0;
    }
    return { vectors, tokens };
  }

  private async request(input: string[]): Promise<OllamaEmbedResponse> {
    let res: Response;
    try {
      res = await fetch(`${this.opts.host}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // truncate: over-long inputs are cut to the model's context instead of failing the whole ingest.
        body: JSON.stringify({ model: this.opts.model, input, truncate: true }),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err) {
      throw new AppError("EMBEDDING_API", `Cannot reach Ollama at ${this.opts.host}. Is the Ollama app running?`, {
        cause: err,
      });
    }
    if (res.ok) return (await res.json()) as OllamaEmbedResponse;
    const body = await res.text();
    if (res.status === 404 || /not found/i.test(body)) {
      throw new AppError(
        "EMBEDDING_API",
        `Ollama embedding model "${this.opts.model}" is not installed. Run: ollama pull ${this.opts.model}`,
        { details: { status: res.status } },
      );
    }
    throw new AppError("EMBEDDING_API", `Ollama embed HTTP ${res.status}: ${body.slice(0, 300)}`, {
      details: { status: res.status },
    });
  }
}
