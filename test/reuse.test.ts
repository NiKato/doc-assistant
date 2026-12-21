import { describe, expect, it } from "vitest";
import { AnswerMemory, isReusable, questionKey } from "../src/qa/reuse";
import type { QaResult } from "../src/qa/schema";

const base = { question: "q", traceId: "t1", retrieved: [] };
const answered = (over: object = {}): QaResult => ({
  ...base, status: "answered", answer: "22 days.", citations: [], citationIssues: [], unsupportedClaims: [], ...over,
});

describe("answer reuse", () => {
  it("ignores spacing, closing punctuation and the first letter's case, nothing else", () => {
    expect(questionKey("  How many   days? ")).toBe(questionKey("how many days"));
    expect(questionKey("Travel to the US?")).not.toBe(questionKey("Travel to the us?"));
    expect(questionKey("Can I expense it?")).not.toBe(questionKey("Can't I expense it?"));
    expect(questionKey("Is 1.5 days ok?")).not.toBe(questionKey("Is 15 days ok?"));
  });

  it("only repeats results that passed every check", () => {
    expect(isReusable(answered())).toBe(true);
    expect(isReusable(answered({ citationIssues: [{ chunkId: "a", quote: "x y", problem: "quote_not_found" }] }))).toBe(false);
    expect(isReusable(answered({ unsupportedClaims: [{ sentence: "s", reason: "number", detail: "5" }] }))).toBe(false);
    expect(isReusable({ ...base, status: "insufficient_context", reason: "", decidedBy: "model" })).toBe(true);
    expect(isReusable({ ...base, status: "insufficient_context", reason: "", decidedBy: "verification" })).toBe(false);
    expect(isReusable({ ...base, status: "error", code: "LLM_API", message: "" })).toBe(false);
  });

  it("forgets everything when the documents change, and an entry when a newer result isn't reusable", () => {
    const m = new AnswerMemory();
    m.put("a", "docs1", answered());
    expect(m.get("A?", "docs1")).toBeDefined();
    expect(m.get("a", "docs2")).toBeUndefined();
    m.put("b", "docs2", answered());
    expect(m.get("a", "docs1")).toBeUndefined();
    m.put("b", "docs2", { ...base, status: "error", code: "LLM_API", message: "" });
    expect(m.get("b", "docs2")).toBeUndefined();
  });

  it("drops the least recently used entry when full", () => {
    const m = new AnswerMemory(2);
    m.put("a", "d", answered());
    m.put("b", "d", answered());
    m.get("a", "d");
    m.put("c", "d", answered());
    expect(["a", "b", "c"].map((q) => m.get(q, "d") !== undefined)).toEqual([true, false, true]);
  });
});
