import { describe, expect, it } from "vitest";
import { compareRuns, formatComparison } from "../evals/compare";
import { loadConfig } from "../src/config";
import type { AuditRecord } from "../src/observability/audit";
import { buildReport, formatReport, formatSummary } from "../src/observability/report";
import type { TraceRecord } from "../src/observability/trace";

const DAY = { from: "2026-12-10T00:00:00.000Z", to: "2026-12-11T00:00:00.000Z" };

function trace(operation: string, outcome: string, at: string, totalMs = 30_000, code?: string): TraceRecord {
  return {
    traceId: `${operation}-${outcome}-${at}-${Math.random()}`,
    operation,
    startedAt: at,
    totalMs,
    stages: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    embeddingTokens: 0,
    llmCalls: 1,
    estCostUsd: null,
    retrieval: undefined,
    outcome,
    error: code ? { code, message: "x" } : undefined,
    attributes: {},
  };
}

const declined = (question: string, content: "full" | "hashed"): AuditRecord => ({
  type: "qa",
  at: "2026-12-10T09:00:00.000Z",
  traceId: "t",
  userId: "anna",
  content,
  latencyMs: 1,
  indexVersion: null,
  embedder: "e",
  model: "m",
  question,
  status: "insufficient_context",
  decidedBy: "retrieval",
  answer: null,
  citations: [],
  rejectedCitations: [],
  clarifyingQuestion: null,
  declineReason: null,
  retrieved: [],
  error: null,
});

describe("daily report", () => {
  it("counts answers flagged for claims their quotes don't contain, and raises a notice", () => {
    const flagged = { ...trace("qa", "answered:with_unsupported_claims", "2026-12-10T08:00:00Z", 20_000), attributes: { unsupportedClaims: 1 } };
    const both = { ...trace("qa", "answered:with_citation_issues", "2026-12-10T09:00:00Z", 20_000), attributes: { unsupportedClaims: 2 } };
    const r = buildReport([flagged, both, trace("qa", "answered", "2026-12-10T10:00:00Z", 20_000)], [], DAY);
    expect(r.questions).toMatchObject({ total: 3, answered: 3, answeredWithCitationIssues: 1, answeredWithUnsupportedClaims: 2 });
    expect(r.alerts.map((a) => a.message).join("\n")).toMatch(/2 answer\(s\) stated a number or a "not"/);
  });


  it("counts outcomes, latency and extractions inside the period only", () => {
    const traces = [
      trace("qa", "answered", "2026-12-10T08:00:00Z", 20_000),
      trace("qa", "answered:with_citation_issues", "2026-12-10T09:00:00Z", 40_000),
      trace("qa", "abstained:retrieval", "2026-12-10T10:00:00Z", 1_000),
      trace("qa", "clarification", "2026-12-10T11:00:00Z", 30_000),
      trace("extract", "ok:repaired", "2026-12-10T12:00:00Z"),
      trace("qa", "answered", "2026-12-09T08:00:00Z"), // previous day
      trace("qa", "answered", "2026-12-11T00:00:00Z"), // next day: excluded
    ];
    const r = buildReport(traces, [], DAY);
    expect(r.questions).toMatchObject({ total: 4, answered: 2, answeredWithCitationIssues: 1, declinedByRetrieval: 1, clarification: 1, errors: 0 });
    expect(r.questions.p50Ms).toBe(20_000);
    expect(r.questions.p95Ms).toBe(40_000);
    expect(r.extractions).toMatchObject({ total: 1, repaired: 1 });
    expect(r.previous).toEqual({ questions: 1, retrievalDeclineRate: 0 });
    expect(r.alerts.map((a) => a.level)).toEqual(["notice"]); // the citation issue
  });

  it("raises critical alerts for outages, and warnings for error rate and slowness", () => {
    const traces = [
      trace("qa", "error", "2026-12-10T08:00:00Z", 5, "LLM_UNAVAILABLE"),
      trace("qa", "answered", "2026-12-10T09:00:00Z", 200_000),
      trace("qa", "error", "2026-12-10T10:00:00Z", 5, "INPUT"),
    ];
    const r = buildReport(traces, [], DAY);
    expect(r.errorsByCode).toEqual({ LLM_UNAVAILABLE: 1, INPUT: 1 });
    expect(r.alerts).toEqual([
      { level: "critical", message: expect.stringContaining("LLM_UNAVAILABLE") },
      { level: "warning", message: expect.stringContaining("Error rate 67%") },
      { level: "warning", message: expect.stringContaining("200 s") },
    ]);
  });

  it("flags many questions that found no document, once there are enough to judge", () => {
    const many = Array.from({ length: 6 }, (_, i) => trace("qa", i < 3 ? "abstained:retrieval" : "answered", `2026-12-10T0${i}:00:00Z`));
    expect(buildReport(many, [], DAY).alerts).toEqual([{ level: "notice", message: expect.stringContaining("50% of questions found no relevant document") }]);
    expect(buildReport(many.slice(0, 3), [], DAY).alerts).toEqual([]); // 3 questions: too few
  });

  it("puts declined question text in the file report only, never in the webhook summary", () => {
    const traces = [trace("qa", "abstained:retrieval", "2026-12-10T09:00:00Z")];
    const audit = [declined("What is the 401(k) match?", "full"), declined("hmac:abc", "hashed")];
    const r = buildReport(traces, audit, DAY);
    expect(r.declinedQuestions).toHaveLength(1); // hashed records have no readable text
    expect(r.byUser).toEqual({ anna: 2 });
    expect(formatReport(r)).toContain("What is the 401(k) match?");
    expect(formatSummary(r)).not.toContain("401(k)");
  });

  it("handles an empty period", () => {
    const r = buildReport([], [], DAY);
    expect(r.questions.total).toBe(0);
    expect(r.questions.p50Ms).toBeNull();
    expect(r.previous).toBeNull();
    expect(formatSummary(r)).toContain("No alerts.");
  });

  it("only accepts an https webhook (or http to localhost)", () => {
    const base = { LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local" };
    expect(() => loadConfig({ ...base, REPORT_WEBHOOK_URL: "http://hooks.example.com/x" })).toThrow(/https/);
    expect(loadConfig({ ...base, REPORT_WEBHOOK_URL: "https://hooks.example.com/x" }).report.webhookUrl).toBe("https://hooks.example.com/x");
    expect(loadConfig({ ...base, REPORT_WEBHOOK_URL: "http://localhost:9000/hook" }).report.webhookUrl).toBeDefined();
  });
});

describe("eval baseline comparison", () => {
  const run = (passRate: number, results: [string, boolean][], model = "qwen") => ({
    summary: { mode: "full", dataset: "acme", embedder: "bge", model, passRate },
    results: results.map(([id, pass]) => ({ id, pass })),
  });

  it("shows a fixed and a broken case even when the pass rate is unchanged", () => {
    const c = compareRuns(
      run(0.5, [["a", true], ["b", false], ["c", false], ["gone", true]]),
      run(0.5, [["a", false], ["b", true], ["c", false], ["new", true]]),
    );
    expect(c).toMatchObject({ broken: ["a"], fixed: ["b"], stillFailing: ["c"], added: [{ id: "new", pass: true }], missing: ["gone"] });
    const text = formatComparison(c, "baseline-full.json");
    expect(text).toContain("BROKEN (passed before, fail now): a");
    expect(text).toContain("50% → 50%");
  });

  it("names changed settings as the likely cause, and ignores missing cases in partial runs", () => {
    const c = compareRuns(run(1, [["a", true], ["b", true]]), run(1, [["a", true]], "llama"), { partial: true });
    expect(c.settingsChanged).toEqual([{ key: "model", baseline: "qwen", now: "llama" }]);
    expect(c.missing).toEqual([]);
    expect(formatComparison(c, "b.json")).toContain("no case changed");
  });

  it("counts repeated answers but keeps them out of the times", () => {
    const at = "2026-12-10T09:00:00Z";
    const repeat = { ...trace("qa", "answered", at, 3), attributes: { reused: true } };
    const r = buildReport([trace("qa", "answered", at, 40_000), repeat, repeat], [], { from: "2026-12-10T00:00:00Z", to: "2026-12-11T00:00:00Z" });
    expect(r.questions).toMatchObject({ total: 3, answered: 3, reused: 2, p50Ms: 40_000 });
    expect(formatSummary(r)).toContain("2 repeated an earlier answer");
  });
});
