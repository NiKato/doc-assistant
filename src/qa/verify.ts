import { canonicalForMatch } from "../ingest/normalize";
import type { RetrievalHit } from "../types";
import { quoteInContext } from "./context";
import type { CitationIssue, QaModelOutput, VerifiedCitation } from "./schema";

/**
 * Deterministic grounding check. A citation counts only if (1) it points at a chunk we
 * actually sent and (2) its quote appears in that chunk. This catches hallucinated
 * ids and paraphrased "quotes" — it does not prove the answer follows from the quote.
 *
 * Small models sometimes shorten an id ("#3" for "what-it-does.md#3"). Such a citation is kept only if
 * exactly one chunk we sent has an id ending that way and contains the quote word for word; it is
 * recorded under that chunk's real id. Any other unknown id stays an unknown chunk.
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
    const quote = canonicalForMatch(stripEdges(c.quote));
    const chunk = byId.get(c.chunk_id) ?? resolveShortId(c.chunk_id, quote, hits);
    if (!chunk) {
      issues.push({ chunkId: c.chunk_id, quote: c.quote, problem: "unknown_chunk" });
      continue;
    }
    // One word or number ("22") matches almost any passage and proves nothing. Real answers in our runs
    // cite at least two words (shortest seen: "headcount: 214").
    if (quote.split(/\s+/).filter(Boolean).length < 2) {
      issues.push({ chunkId: c.chunk_id, quote: c.quote, problem: "quote_too_short" });
      continue;
    }
    if (!canonicalForMatch(chunk.text).includes(quote)) {
      issues.push({ chunkId: c.chunk_id, quote: c.quote, problem: "quote_not_found" });
      continue;
    }
    const key = `${chunk.id}::${quote}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const context = quoteInContext(chunk.text, stripEdges(c.quote));
    valid.push({ chunkId: chunk.id, source: chunk.source, section: chunk.section, quote: c.quote, ...(context ? { context } : {}) });
  }
  return { valid, issues };
}

function resolveShortId(id: string, quote: string, hits: RetrievalHit[]) {
  const short = id.trim().replace(/^(\d+)$/, "#$1");
  if (!/#\d+$/.test(short) || quote.split(/\s+/).filter(Boolean).length < 2) return undefined;
  // "#3" may stand for any document's third chunk; "time-off.md#1" for "handbook/time-off.md#1". Nothing else.
  const fits = hits
    .map((h) => h.chunk)
    .filter((ch) => (short.startsWith("#") ? ch.id.endsWith(short) : ch.id.endsWith(`/${short}`)) && canonicalForMatch(ch.text).includes(quote));
  return fits.length === 1 ? fits[0] : undefined;
}

/**
 * Quote marks and ellipses at the edges are how people (and models) mark a quote, not part of it:
 * “…receive 22 days…” quotes "receive 22 days". An ellipsis in the middle means words were skipped,
 * so that quote is not exact and fails.
 */
function stripEdges(q: string): string {
  const edge = /^(?:\s|\.\.\.|…|["'“”‘’«»„])+|(?:\s|\.\.\.|…|["'“”‘’«»„])+$/g;
  return q.replace(edge, "");
}
