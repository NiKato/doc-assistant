import type { UnsupportedClaim } from "./claims";
import type { QuoteContext } from "./context";
import type { NearbyFigure } from "./nearby";
import { z } from "zod";

/**
 * What the model must return. A status enum (not free text) makes abstention and
 * clarification first-class, machine-checkable outcomes instead of phrasing to parse.
 */
export const QaModelOutput = z.object({
  // Listed first on purpose: the model writes this before choosing a status, which makes
  // it notice "several plans/offices match" instead of answering from the first match.
  interpretations: z
    .array(z.string())
    .describe(
      "Distinct things in the context the question could refer to (e.g. each matching plan, office or policy). One entry if the question is specific.",
    ),
  status: z
    .enum(["answered", "insufficient_context", "needs_clarification"])
    .describe("answered only if every claim is supported by the provided chunks."),
  answer: z.string().describe("The answer, plain prose. Empty string unless status is 'answered'."),
  citations: z
    .array(
      z.object({
        chunk_id: z.string().describe("The id attribute of the supporting chunk, copied exactly."),
        quote: z.string().describe("A short exact substring of that chunk (under 25 words) that supports the claim."),
      }),
    )
    .describe("One or more citations when answered; empty otherwise."),
  clarifying_question: z
    .string()
    .nullable()
    .describe("When status is 'needs_clarification': one question that would disambiguate. Otherwise null."),
  missing_information: z
    .string()
    .nullable()
    .describe("When status is 'insufficient_context': what the sources lack. Otherwise null."),
});
export type QaModelOutput = z.infer<typeof QaModelOutput>;

export interface VerifiedCitation {
  chunkId: string;
  source: string;
  section: string | null;
  quote: string;
  /** The paragraph the quote stands in, from the document. */
  context?: QuoteContext;
}

export interface CitationIssue {
  chunkId: string;
  quote: string;
  /** quote_too_short: a single word or number, which would match almost anything. */
  problem: "unknown_chunk" | "quote_not_found" | "quote_too_short";
}

interface QaBase {
  question: string;
  traceId: string;
  /** Passages the search returned, best first, with where they come from. */
  retrieved: { chunkId: string; score: number; source?: string; section?: string | null }[];
  /** Relevance a passage needs for the question to go to the model (absent if the search didn't run). */
  cutoff?: number;
  /** Set when this is an earlier result for the same question and document text (src/qa/reuse.ts). */
  reused?: { answeredAt: string; traceId: string; /** Written beforehand for a demo (src/qa/prepared.ts). */ prepared?: true };
}

/** A passage the search found, with its text: shown while the answer is still being written. */
export interface FoundPassage {
  source: string;
  section: string | null;
  text: string;
}

/** Result returned to callers. Discriminated on `status`; no exceptions for expected outcomes. */
export type QaResult = QaBase &
  (
    | {
        status: "answered";
        answer: string;
        citations: VerifiedCitation[];
        citationIssues: CitationIssue[];
        /** Numbers or negative claims in the answer that no verified quote contains (src/qa/claims.ts). */
        unsupportedClaims: UnsupportedClaim[];
        /** Figures beside a quote that the answer leaves out; absent if there are none. */
        nearby?: NearbyFigure[];
      }
    | {
        status: "insufficient_context";
        reason: string;
        /** retrieval = gated before the LLM; model = LLM abstained; verification = citations failed checks. */
        decidedBy: "retrieval" | "model" | "verification";
      }
    | { status: "needs_clarification"; clarifyingQuestion: string }
    | { status: "error"; code: string; message: string }
  );
