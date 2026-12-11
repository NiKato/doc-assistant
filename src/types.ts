export type SourceType = "markdown" | "text" | "json" | "csv" | "pdf" | "docx";

/** A loaded document after format-specific parsing and text normalization. */
export interface NormalizedDocument {
  /** Path relative to the docs directory, forward slashes. Stable identifier. */
  source: string;
  type: SourceType;
  title: string;
  sections: Section[];
}

export interface Section {
  /** Heading path such as "Leave > Parental leave", or null for untitled text. */
  heading: string | null;
  text: string;
}

export interface Chunk {
  /** `${source}#${chunkIndex}` */
  id: string;
  source: string;
  title: string;
  section: string | null;
  chunkIndex: number;
  text: string;
}

export interface RetrievalHit {
  chunk: Chunk;
  score: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const emptyUsage = (): TokenUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}
