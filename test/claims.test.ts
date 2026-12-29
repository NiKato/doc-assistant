/**
 * Claim check (src/qa/claims.ts). The answers and quotes below are real model outputs from eval runs on this
 * repository's sample documents, including the ones it must catch and the one known false alarm.
 */
import { describe, expect, it } from "vitest";
import { answerQuestion } from "../src/qa/answer";
import { findUnsupportedClaims, numbersIn, splitSentences } from "../src/qa/claims";
import { buildRetriever, FakeLlm, newTrace } from "./helpers";

const q = (quote: string) => ({ quote });

describe("numbersIn / splitSentences", () => {
  it("normalizes thousands separators, trailing zeros and number words", () => {
    expect(numbersIn("5,800 EUR, 2.50 and 2.0, two rounds, 50%")).toEqual(["5800", "2.50", "2", "50", "2"]);
    expect(numbersIn("1,500 vs 1500")).toEqual(["1500", "1500"]);
  });
  it("splits sentences without breaking on decimals", () => {
    expect(splitSentences("It costs 2.5 EUR. Yes, you can. 3 days.")).toEqual(["It costs 2.5 EUR.", "Yes, you can.", "3 days."]);
  });
});

describe("findUnsupportedClaims: real answers it must flag", () => {
  it("the vacation answer that added 'do not need specific approval' (no quote says so)", () => {
    const flags = findUnsupportedClaims(
      "Full-time employees receive 22 days of paid vacation per year. Part-time employees accrue vacation pro rata to their contracted hours and do not need specific approval for taking vacation, but requests over 5 consecutive working days should be submitted at least 4 weeks in advance.",
      [
        q("Full-time employees receive 22 days of paid vacation per calendar year, accrued monthly."),
        q("Vacation requests of more than 5 consecutive working days should be submitted to your manager at least 4 weeks in advance."),
      ],
      "How many vacation days do I get, and do I need approval?",
    );
    expect(flags).toEqual([expect.objectContaining({ reason: "negation", detail: "not" })]);
  });

  it("the meal limit whose quote was rejected: 100 EUR is in no kept quote", () => {
    const flags = findUnsupportedClaims(
      "Yes, you can book premium economy for an 8-hour international flight. Your daily meal limit abroad is 100 EUR.",
      [q("For flights with a scheduled duration over 6 hours, employees may book premium economy.")],
      "For an 8-hour international flight, can I book premium economy, and what is my daily meal limit abroad?",
    );
    // "8" comes from the question, so only the meal limit is flagged.
    expect(flags.map((f) => [f.reason, f.detail])).toEqual([["number", "100"]]);
  });

  it("an included amount stated without its own quote", () => {
    const flags = findUnsupportedClaims("The extra hours beyond the included 1 hour in Care Basic cost 60 EUR per hour.", [
      q("Work outside a package, extra design revision rounds and changes beyond a maintenance plan are billed at our hourly rate of 60 EUR."),
    ]);
    expect(flags.map((f) => f.detail)).toEqual(["1"]);
  });

  it("'there is no mention of approval' when the document does say who approves", () => {
    const flags = findUnsupportedClaims(
      "Full-time employees receive 22 days of paid vacation per calendar year. There is no mention of needing approval for taking vacation days.",
      [q("Full-time employees receive 22 days of paid vacation per calendar year, accrued monthly.")],
    );
    expect(flags).toHaveLength(1);
    expect(flags[0]!.sentence).toMatch(/^There is no mention/);
  });
});

describe("findUnsupportedClaims: what it lets through", () => {
  it("numbers written differently from the quote (5800 vs 5,800; two vs 2) and numbers from the question", () => {
    expect(
      findUnsupportedClaims("The Business package costs 5800 EUR and includes 2 rounds of revisions.", [
        q("Price: 5,800 EUR. Typical timeline: 6 weeks from kickoff."),
        q("Each package includes two rounds of design revisions."),
      ]),
    ).toEqual([]);
  });

  it("a 'no' when a quote also negates", () => {
    expect(
      findUnsupportedClaims("No, the organization cannot launch the new site on a Friday.", [
        q("We launch on Tuesdays, Wednesdays or Thursdays only, never on a Friday or before a public holiday,"),
      ]),
    ).toEqual([]);
  });

  it("knows that nobody and nothing negate too, in a quote and in an answer", () => {
    expect(findUnsupportedClaims("No, you will not be disciplined.", [q("Nobody will be disciplined for reporting an incident")])).toEqual([]);
    expect(findUnsupportedClaims("Nobody has to report it.", [q("Suspected incidents must be reported")]).map((f) => f.detail)).toEqual(["Nobody"]);
  });

  it("known false alarm: a correct 'No' drawn from a positive sentence is flagged (the document's own 'No.' wasn't quoted)", () => {
    const flags = findUnsupportedClaims("No, Brightfield Studio sets up your site on a managed hosting provider where you own the account.", [
      q("We set your site up on a managed hosting provider in an account that you own"),
    ]);
    expect(flags.map((f) => f.reason)).toEqual(["negation"]);
  });

  it("known blind spot: a wrong claim built only from the quotes' own words and numbers passes", () => {
    expect(
      findUnsupportedClaims("Employees get 5 days of vacation and must apply 22 weeks ahead.", [
        q("Full-time employees receive 22 days of paid vacation"),
        q("more than 5 consecutive working days should be submitted to your manager at least 4 weeks in advance"),
      ]),
    ).toEqual([]);
  });
});

describe("answerQuestion attaches the flags", () => {
  it("returns the answer with unsupportedClaims and records them in the trace", async () => {
    const { retriever } = await buildRetriever();
    const llm = new FakeLlm([
      {
        interpretations: ["vacation"],
        status: "answered",
        answer: "Full-time employees get 22 days. Unused days do not expire.",
        citations: [{ chunk_id: "handbook/time-off.md#0", quote: "22 days of paid vacation" }],
        clarifying_question: null,
        missing_information: null,
      },
    ]);
    const { trace, sink } = newTrace();
    const r = await answerQuestion("How many vacation days?", { retriever, llm }, trace);
    expect(r).toMatchObject({ status: "answered", unsupportedClaims: [{ reason: "negation", sentence: "Unused days do not expire." }] });
    expect(sink.records[0]).toMatchObject({ outcome: "answered:with_unsupported_claims" });
  });
});
