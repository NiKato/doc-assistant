export type EmbedKind = "document" | "query";

export interface EmbedResult {
  vectors: number[][];
  tokens: number;
}

export interface Embedder {
  /** Identifies model + settings. Stored in the index; a mismatch at query time is an error. */
  readonly id: string;
  /** Sensible retrieval gate for this embedder's score distribution (cosine). */
  readonly defaultMinScore: number;
  embed(texts: string[], kind: EmbedKind): Promise<EmbedResult>;
}

export function l2normalize(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? v : v.map((x) => x / norm);
}

/** Vectors are stored normalized, so cosine similarity is a dot product. */
export function dot(a: number[], b: number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
  return s;
}
