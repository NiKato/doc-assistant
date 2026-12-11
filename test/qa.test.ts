import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors";
import { answerQuestion } from "../src/qa/answer";
import { verifyCitations } from "../src/qa/verify";
import { buildRetriever, FakeLlm, newTrace } from "./helpers";

const answered = (chunk_id: string, quote: string) => ({
  interpretations: ["vacation"],
  status: "answered",
  answer: "Full-time employees get 22 days.",
  citations: [{ chunk_id, quote }],
  clarifying_question: null,
  missing_information: null,
});

describe("verifyCitations", () => {
  it("accepts exact quotes (case/whitespace-insensitive) and rejects unknown ids or paraphrases", async () => {
    const { retriever } = await buildRetriever();
    const { hits } = await retriever.retrieve("vacation days");
    const id = hits[0]!.chunk.id;
    const { valid, issues } = verifyCitations(
      [
        { chunk_id: id, quote: "receive 22 DAYS of paid   vacation" },
        { chunk_id: id, quote: "employees get twenty-two days" },
        { chunk_id: "made-up#9", quote: "22 days" },
      ],
      hits,
    );
    expect(valid).toHaveLength(1);
    expect(issues.map((i) => i.problem)).toEqual(["quote_not_found", "unknown_chunk"]);
  });
});

describe("answerQuestion", () => {
  it("returns a verified, cited answer", async () => {
    const { retriever } = await buildRetriever();
    const llm = new FakeLlm([answered("handbook/time-off.md#0", "22 days of paid vacation")]);
    const { trace, sink } = newTrace();
    const r = await answerQuestion("How many vacation days?", { retriever, llm }, trace);
    expect(r.status).toBe("answered");
    if (r.status === "answered") expect(r.citations[0]!.source).toBe("handbook/time-off.md");
    // prompt contains the chunk id and the question; trace has cost + retrieval
    expect(String(llm.requests[0]!.messages[0]!.content)).toContain('id="handbook/time-off.md#0"');
    expect(sink.records[0]).toMatchObject({ outcome: "answered", llmCalls: 1 });
    expect(sink.records[0]!.estCostUsd).toBeGreaterThan(0);
  });

  it("abstains at the retrieval gate without calling the LLM", async () => {
    const { retriever } = await buildRetriever();
    const llm = new FakeLlm([]);
    const r = await answerQuestion("sourdough bread recipe", { retriever, llm }, newTrace().trace);
    expect(r).toMatchObject({ status: "insufficient_context", decidedBy: "retrieval" });
    expect(llm.requests).toHaveLength(0);
  });

  it("downgrades an answer whose citations cannot be verified", async () => {
    const { retriever } = await buildRetriever();
    const llm = new FakeLlm([answered("handbook/time-off.md#0", "employees get 40 days")]);
    const r = await answerQuestion("How many vacation days?", { retriever, llm }, newTrace().trace);
    expect(r).toMatchObject({ status: "insufficient_context", decidedBy: "verification" });
  });

  it("passes through model abstention and clarification", async () => {
    const { retriever } = await buildRetriever();
    const llm = new FakeLlm([
      { interpretations: [], status: "insufficient_context", answer: "", citations: [], clarifying_question: null, missing_information: "No pension info." },
      { interpretations: ["vacation", "parental leave"], status: "needs_clarification", answer: "", citations: [], clarifying_question: "Which leave type?", missing_information: null },
    ]);
    expect(await answerQuestion("vacation pension match?", { retriever, llm }, newTrace().trace)).toMatchObject({
      status: "insufficient_context", decidedBy: "model", reason: "No pension info.",
    });
    expect(await answerQuestion("how long is leave?", { retriever, llm }, newTrace().trace)).toMatchObject({
      status: "needs_clarification", clarifyingQuestion: "Which leave type?",
    });
  });

  it("returns typed errors instead of throwing", async () => {
    const { retriever } = await buildRetriever();
    const llm = new FakeLlm([new AppError("LLM_REFUSAL", "declined")]);
    expect(await answerQuestion("vacation days?", { retriever, llm }, newTrace().trace)).toMatchObject({ status: "error", code: "LLM_REFUSAL" });
    expect(await answerQuestion("   ", { retriever, llm }, newTrace().trace)).toMatchObject({ status: "error", code: "INPUT" });
  });
});
