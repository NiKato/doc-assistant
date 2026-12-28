import { describe, expect, it } from "vitest";
import { answerQuestion } from "../src/qa/answer";
import { quoteInContext } from "../src/qa/context";
import { findNearbyFigures } from "../src/qa/nearby";
import { buildRetriever, FakeLlm, newTrace } from "./helpers";

const figures = (question: string, answer: string, quote: string, paragraph: string) =>
  findNearbyFigures(question, answer, [{ quote, context: quoteInContext(paragraph, quote)! }]).map((f) => f.figure);

describe("figures beside a quote that the answer leaves out", () => {
  it("points out the deadline next to the one that was quoted", () => {
    const rule = "Receipts must be submitted within 14 days of the end of the trip.";
    const cutoff = "Expenses submitted later than 90 days after the trip will not be reimbursed.";
    const q = "How many days after a trip can I still submit receipts?";
    expect(figures(q, "Up to 90 days after the trip.", cutoff, `${rule} ${cutoff}`)).toEqual(["14 days"]);
    // told already, in the answer or as a marked quote
    expect(figures(q, "Within 14 days, and never after 90 days.", cutoff, `${rule} ${cutoff}`)).toEqual([]);
    expect(findNearbyFigures(q, "Up to 90 days.", [rule, cutoff].map((quote) => ({ quote, context: quoteInContext(`${rule} ${cutoff}`, quote)! })))).toEqual([]);
  });

  it.each([
    ["How much can I spend on a client dinner?", "Up to 120 EUR.", "Dinners with a client above 120 EUR are never reimbursed.", "A client dinner may cost up to 70 EUR. Dinners with a client above 120 EUR are never reimbursed.", ["70 EUR"]],
    ["What discount do employees get in the shop?", "10%.", "Employees get a 10% discount in the shop.", "Employees get a 10% discount in the shop. In December the employee discount in the shop is 25%.", ["25%"]],
  ])("works for amounts and percentages: %s", (q, a, quote, paragraph, want) => {
    expect(figures(q, a, quote, paragraph)).toEqual(want);
  });

  it.each([
    ["another subject", "How much can I expense for an external monitor?", "Up to 250 EUR.", "One external monitor, up to 250 EUR.", "One external monitor, up to 250 EUR. Headsets and keyboards are reimbursed up to 80 EUR each."],
    ["another kind of figure", "Who approves overtime?", "The shift lead approves overtime.", "Overtime is approved by the shift lead.", "Overtime is approved by the shift lead. Overtime above 10 hours is approved by the site manager."],
    ["the same time in other units", "How long is my password valid?", "For 1 year.", "A password is valid for 1 year.", "A password is valid for 1 year. After 12 months the password is no longer valid."],
  ])("stays quiet about %s", (_, q, a, quote, paragraph) => {
    expect(figures(q, a, quote, paragraph)).toEqual([]);
  });

  it("misses a sentence that says it in other words (a known limit)", () => {
    expect(figures("How long can I claim travel costs?", "Up to 90 days.", "Later than 90 days nothing is paid.", "Receipts are due within 14 days. Later than 90 days nothing is paid.")).toEqual([]);
  });

  it("comes with the answer, here the misleading one qwen2.5:7b really gave", async () => {
    const { retriever } = await buildRetriever("# Travel expenses\n\n## Submitting expenses\n\nReceipts must be submitted in the expense tool within 14 days of the end of the trip. Expenses submitted later than 90 days after the trip will not be reimbursed.");
    const id = (await retriever.retrieve("submit receipts trip")).hits.find((h) => h.chunk.text.includes("90 days"))!.chunk.id;
    const llm = new FakeLlm([{
      interpretations: ["14 days of the end of the trip"],
      status: "answered",
      answer: "You can still submit receipts up to 90 days after the trip, but expenses submitted later than that will not be reimbursed.",
      citations: [{ chunk_id: id, quote: "Expenses submitted later than 90 days after the trip will not be reimbursed." }],
      clarifying_question: null,
      missing_information: null,
    }]);
    const { trace, sink } = newTrace();
    const r = await answerQuestion("How many days after a trip can I still submit receipts?", { retriever, llm }, trace);
    expect(r).toMatchObject({ status: "answered", unsupportedClaims: [], nearby: [{ figure: "14 days", sentence: "Receipts must be submitted in the expense tool within 14 days of the end of the trip." }] });
    expect(sink.records[0]).toMatchObject({ outcome: "answered" }); // worth reading, not a failed check
  });

  it("is absent from an answer that leaves nothing out", async () => {
    const { retriever } = await buildRetriever();
    const llm = new FakeLlm([{ interpretations: ["vacation"], status: "answered", answer: "22 days.", citations: [{ chunk_id: "handbook/time-off.md#0", quote: "22 days of paid vacation" }], clarifying_question: null, missing_information: null }]);
    expect(await answerQuestion("How many vacation days?", { retriever, llm }, newTrace().trace)).not.toHaveProperty("nearby");
  });
});
