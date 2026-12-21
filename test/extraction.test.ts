import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors";
import { extract } from "../src/extraction/extract";
import { policySpec } from "../src/extraction/schemas";
import { FakeLlm, newTrace } from "./helpers";

const DOC = `Expense Policy. Owner: Finance Operations. Effective 1 February 2026.
Receipts must be submitted within 30 days. Contact travel-desk@halden.example.`;

const record = (overrides: Record<string, unknown> = {}) => ({
  title: "Expense Policy",
  owner_team: "Finance Operations",
  effective_date: "2026-02-01",
  applies_to: ["employees"],
  obligations: [{ requirement: "Submit receipts", deadline: "within 30 days", evidence: "Receipts must be submitted within 30 days.", who: null }],
  contact_email: "travel-desk@halden.example",
  ...overrides,
});

describe("extract", () => {
  it("returns ok on first valid attempt", async () => {
    const llm = new FakeLlm([record()]);
    const r = await extract(policySpec, DOC, llm, newTrace().trace, 2);
    expect(r).toMatchObject({ status: "ok", attempts: 1 });
  });

  it("feeds validation problems back and repairs on retry", async () => {
    const llm = new FakeLlm([record({ effective_date: "Feb 1 2026", contact_email: "finance@invented.example" }), record()]);
    const { trace, sink } = newTrace();
    const r = await extract(policySpec, DOC, llm, trace, 2);
    expect(r).toMatchObject({ status: "ok", attempts: 2 });
    const feedback = String(llm.requests[1]!.messages.at(-1)!.content);
    expect(feedback).toContain("not a valid YYYY-MM-DD");
    expect(feedback).toContain("does not appear in the document");
    expect(sink.records[0]).toMatchObject({ outcome: "ok:repaired", llmCalls: 2 });
  });

  it("returns flagged data when still invalid after max attempts", async () => {
    const bad = record({ obligations: [{ requirement: "x", deadline: null, evidence: "made-up quote", who: null }] });
    const r = await extract(policySpec, DOC, new FakeLlm([bad, bad]), newTrace().trace, 2);
    expect(r.status).toBe("invalid");
    if (r.status === "invalid") expect(r.issues[0]).toMatch(/not an exact quote/);
  });

  it("retries malformed output but not non-retryable errors", async () => {
    const retried = await extract(policySpec, DOC, new FakeLlm([new AppError("LLM_INVALID_OUTPUT", "bad json"), record()]), newTrace().trace, 2);
    expect(retried).toMatchObject({ status: "ok", attempts: 2 });
    const auth = await extract(policySpec, DOC, new FakeLlm([new AppError("LLM_AUTH", "no key"), record()]), newTrace().trace, 2);
    expect(auth).toMatchObject({ status: "error", code: "LLM_AUTH", attempts: 1 });
  });

  it("accepts null for fields the document does not state", async () => {
    const r = await extract(policySpec, "Lock your screen when leaving your desk.", new FakeLlm([
      record({ owner_team: null, effective_date: null, contact_email: null, obligations: [{ requirement: "Lock screen", deadline: null, evidence: "Lock your screen", who: null }] }),
    ]), newTrace().trace, 2);
    expect(r.status).toBe("ok");
  });
});
