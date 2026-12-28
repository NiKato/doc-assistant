import { AppError, toAppError } from "../errors";
import type { StructuredLlm } from "../llm/structuredLlm";
import type { Trace } from "../observability/trace";
import type { Retriever } from "../retrieval/retriever";
import { findUnsupportedClaims } from "./claims";
import { findNearbyFigures } from "./nearby";
import { buildQaUserMessage, QA_SYSTEM_PROMPT } from "./prompt";
import { type FoundPassage, QaModelOutput, type QaResult } from "./schema";
import { verifyCitations } from "./verify";

export interface QaDeps {
  retriever: Retriever;
  llm: StructuredLlm;
  /** Called once if the search found relevant passages, before the model starts. */
  onPassages?: (passages: FoundPassage[]) => void;
}

const MAX_QUESTION_CHARS = 2000;

/**
 * retrieve → gate → generate (structured) → verify citations → result.
 * Expected outcomes (abstain, clarify) are values; only unexpected failures become `error`.
 */
export async function answerQuestion(question: string, deps: QaDeps, trace: Trace): Promise<QaResult> {
  const q = question.trim();
  const base: { question: string; traceId: string; retrieved: QaResult["retrieved"]; cutoff?: number } = {
    question: q,
    traceId: trace.traceId,
    retrieved: [],
  };

  try {
    if (q.length === 0) throw new AppError("INPUT", "Question is empty.");
    if (q.length > MAX_QUESTION_CHARS) throw new AppError("INPUT", `Question exceeds ${MAX_QUESTION_CHARS} characters.`);

    const retrieval = await trace.stage("retrieve", () => deps.retriever.retrieve(q));
    trace.recordEmbedding(retrieval.embeddingTokens);
    const retrieved = retrieval.hits.map((h) => ({ chunkId: h.chunk.id, score: round(h.score) }));
    trace.recordRetrieval(retrieved); // traces keep ids and scores only
    base.retrieved = retrieval.hits.map((h) => ({ chunkId: h.chunk.id, score: round(h.score), source: h.chunk.source, section: h.chunk.section }));
    base.cutoff = deps.retriever.minScore;
    trace.set("topScore", round(retrieval.topScore));
    trace.set("minScore", deps.retriever.minScore);

    // Gate 1: nothing relevant retrieved → abstain without an LLM call.
    if (!retrieval.sufficient) {
      const result: QaResult = {
        ...base,
        status: "insufficient_context",
        decidedBy: "retrieval",
        reason: `No sufficiently relevant passages found (best score ${round(retrieval.topScore)} < ${deps.retriever.minScore}).`,
      };
      await trace.finish("abstained:retrieval");
      return result;
    }

    deps.onPassages?.(retrieval.hits.map(({ chunk }) => ({ source: chunk.source, section: chunk.section, text: chunk.text })));

    // Gate 2: the model decides with an explicit status.
    const response = await trace.stage("generate", () =>
      deps.llm.generate({
        purpose: "qa.answer",
        system: QA_SYSTEM_PROMPT,
        messages: [{ role: "user", content: buildQaUserMessage(q, retrieval.hits) }],
        schema: QaModelOutput,
      }),
    );
    trace.recordLlm(response.usage);
    trace.set("model", response.model);
    if (response.servedByFallback) trace.set("servedByFallback", true);
    const out = response.data;

    if (out.status === "needs_clarification") {
      await trace.finish("clarification");
      return {
        ...base,
        status: "needs_clarification",
        clarifyingQuestion: out.clarifying_question ?? "Could you clarify your question?",
      };
    }
    if (out.status === "insufficient_context") {
      await trace.finish("abstained:model");
      return {
        ...base,
        status: "insufficient_context",
        decidedBy: "model",
        reason: out.missing_information ?? "The documents do not contain this information.",
      };
    }

    // Gate 3: an answer without at least one verifiable citation is not returned as an answer.
    const { valid, issues } = verifyCitations(out.citations, retrieval.hits);
    trace.set("citations", { valid: valid.length, invalid: issues.length });
    if (valid.length === 0 || out.answer.trim() === "") {
      await trace.finish("abstained:verification");
      return {
        ...base,
        status: "insufficient_context",
        decidedBy: "verification",
        reason: "The model produced an answer, but none of its citations could be verified against the sources.",
      };
    }

    // Real quotes don't prove the answer stays within them: flag numbers and "not"-claims no quote contains.
    const unsupportedClaims = findUnsupportedClaims(out.answer.trim(), valid, q);
    if (unsupportedClaims.length) trace.set("unsupportedClaims", unsupportedClaims.length);
    // And a figure the answer leaves out, standing right beside its quote, is worth a look. Not a failed check.
    const nearby = findNearbyFigures(q, out.answer.trim(), valid);
    if (nearby.length) trace.set("nearbyFigures", nearby.length);
    await trace.finish(issues.length ? "answered:with_citation_issues" : unsupportedClaims.length ? "answered:with_unsupported_claims" : "answered");
    return { ...base, status: "answered", answer: out.answer.trim(), citations: valid, citationIssues: issues, unsupportedClaims, ...(nearby.length ? { nearby } : {}) };
  } catch (err) {
    const e = toAppError(err);
    // A refused or cut-off reply is billed too.
    const usage = e.details?.["usage"];
    if (usage) trace.recordLlm(usage as Parameters<Trace["recordLlm"]>[0]);
    await trace.finish("error", { code: e.code, message: e.message });
    return { ...base, status: "error", code: e.code, message: e.message };
  }
}

const round = (n: number) => Math.round(n * 1000) / 1000;
