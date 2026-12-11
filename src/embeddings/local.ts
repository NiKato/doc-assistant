import { createHash } from "node:crypto";
import { type EmbedResult, type Embedder, l2normalize } from "./embedder";

const STOPWORDS = new Set(
  "a an the and or of to in on for with is are was were be by at as it its this that from what how do does i my we our you your can if any per after before when which who much many".split(" "),
);

/**
 * Deterministic feature-hashing embedder (unigrams + bigrams, sublinear TF).
 * It is lexical, not semantic: no synonyms, no cross-language matching.
 * Purpose: tests, CI and keyless evals with zero network calls — not production.
 */
export class LocalHashEmbedder implements Embedder {
  readonly id: string;
  readonly defaultMinScore = 0.1;

  constructor(private readonly dimensions = 1024) {
    this.id = `local-hash-v1-${dimensions}`;
  }

  async embed(texts: string[]): Promise<EmbedResult> {
    return { vectors: texts.map((t) => this.vector(t)), tokens: 0 };
  }

  private vector(text: string): number[] {
    const tokens = tokenize(text);
    const features = [...tokens, ...tokens.slice(1).map((t, i) => `${tokens[i]}_${t}`)];
    const counts = new Map<number, number>();
    for (const f of features) {
      const h = createHash("md5").update(f).digest();
      const idx = h.readUInt32LE(0) % this.dimensions;
      const sign = (h[4]! & 1) === 0 ? 1 : -1;
      counts.set(idx, (counts.get(idx) ?? 0) + sign);
    }
    const v = new Array<number>(this.dimensions).fill(0);
    for (const [idx, c] of counts) v[idx] = Math.sign(c) * (1 + Math.log(Math.abs(c) || 1));
    return l2normalize(v);
  }
}

export function tokenize(text: string): string[] {
  return (text.toLowerCase().normalize("NFKD").match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((t) => !STOPWORDS.has(t))
    .map(stem);
}

function stem(t: string): string {
  if (t.length > 4 && t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}
