import { canonicalForMatch } from "../ingest/normalize";
import type { RetrievalHit } from "../types";
import type { CitationIssue, QaModelOutput, VerifiedCitation } from "./schema";

/**
 * Deterministic grounding check. A citation counts only if (1) it points at a chunk we
 * actually sent and (2) its quote appears in that chunk. This catches hallucinated
 * ids and paraphrased "quotes" — it does not prove the answer follows from the quote.
 */
export function verifyCitations(
  citations: QaModelOutput["citations"],
  hits: RetrievalHit[],
): { valid: VerifiedCitation[]; issues: CitationIssue[] } {
  const byId = new Map(hits.map((h) => [h.chunk.id, h.chunk]));
  const valid: VerifiedCitation[] = [];
  const issues: CitationIssue[] = [];
  const seen = new Set<string>();

  for (const c of citations) {
    const chunk = byId.get(c.chunk_id);
    if (!chunk) {
      issues.push({ chunkId: c.chunk_id, quote: c.quote, problem: "unknown_chunk" });
      continue;
    }
    const quote = canonicalForMatch(stripEllipsis(c.quote));
    if (quote.length === 0 || !canonicalForMatch(chunk.text).includes(quote)) {
      issues.push({ chunkId: c.chunk_id, quote: c.quote, problem: "quote_not_found" });
      continue;
    }
    const key = `${chunk.id}::${quote}`;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push({ chunkId: chunk.id, source: chunk.source, section: chunk.section, quote: c.quote });
  }
  return { valid, issues };
}

function stripEllipsis(q: string): string {
  return q.replace(/^\s*(\.\.\.|…)\s*|\s*(\.\.\.|…)\s*$/g, "").replace(/^["']|["']$/g, "");
}
