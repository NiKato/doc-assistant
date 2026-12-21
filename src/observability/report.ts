/**
 * Operations report over a period: volume, outcomes, latency, errors, cost, and alerts.
 *
 * Built from traces (always written, no content) and, when present, the audit log (who asked; the
 * text of declined questions in "full" mode). The summary and alerts never contain question or
 * answer text, so they are safe to send to a chat webhook; declined questions only go in the
 * report file on disk.
 */
import type { AuditRecord } from "./audit";
import type { TraceRecord } from "./trace";

export interface ReportThresholds {
  /** Share of operations ending in error that raises an alert. */
  maxErrorRate: number;
  /** p95 latency of questions, in ms, above which an alert is raised. */
  maxP95Ms: number;
  /** Share of questions declined because no passage was relevant enough: above this, a notice. */
  maxRetrievalDeclineRate: number;
}

export const DEFAULT_THRESHOLDS: ReportThresholds = { maxErrorRate: 0.05, maxP95Ms: 120_000, maxRetrievalDeclineRate: 0.3 };

/** Errors that mean the service is broken, not that one request was bad. */
const CRITICAL_CODES = new Set(["LLM_UNAVAILABLE", "LLM_AUTH", "INDEX_MISSING", "INDEX_INCOMPATIBLE", "EMBEDDING_API", "CONFIG"]);

export interface Alert {
  level: "critical" | "warning" | "notice";
  message: string;
}

export interface Report {
  from: string;
  to: string;
  questions: {
    total: number;
    answered: number;
    answeredWithCitationIssues: number;
    /** Answers with a number or "not"-claim that none of their quotes contains (src/qa/claims.ts). */
    answeredWithUnsupportedClaims: number;
    declinedByRetrieval: number;
    declinedByModel: number;
    declinedByVerification: number;
    clarification: number;
    errors: number;
    /** Repeats of an earlier checked answer, included in the counts above but not in the times below. */
    reused: number;
    p50Ms: number | null;
    p95Ms: number | null;
  };
  extractions: { total: number; ok: number; repaired: number; invalid: number; errors: number; p50Ms: number | null };
  errorsByCode: Record<string, number>;
  costUsd: number | null;
  byUser: Record<string, number> | null;
  /** Declined questions with their text (audit "full" mode only). Never part of the webhook summary. */
  declinedQuestions: { at: string; userId: string; question: string; decidedBy: string | null }[];
  previous: { questions: number; retrievalDeclineRate: number | null } | null;
  alerts: Alert[];
}

const inPeriod = (at: string, from: string, to: string) => at >= from && at < to;

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const rate = (n: number, d: number) => (d ? n / d : null);

export function buildReport(
  allTraces: TraceRecord[],
  allAudit: AuditRecord[],
  period: { from: string; to: string },
  thresholds: ReportThresholds = DEFAULT_THRESHOLDS,
): Report {
  const traces = allTraces.filter((t) => inPeriod(t.startedAt, period.from, period.to));
  const audit = allAudit.filter((a) => inPeriod(a.at, period.from, period.to));
  const qa = traces.filter((t) => t.operation === "qa");
  const ex = traces.filter((t) => t.operation === "extract");
  // Times describe the model; a repeated answer takes milliseconds and would hide a slow one.
  const timed = qa.filter((t) => t.outcome !== "error" && !t.attributes["reused"]).map((t) => t.totalMs);
  const count = (list: TraceRecord[], outcome: string) => list.filter((t) => t.outcome === outcome).length;

  const questions = {
    total: qa.length,
    answered: count(qa, "answered") + count(qa, "answered:with_citation_issues") + count(qa, "answered:with_unsupported_claims"),
    answeredWithCitationIssues: count(qa, "answered:with_citation_issues"),
    // From the attribute, not the outcome: an answer can have both kinds of problem.
    answeredWithUnsupportedClaims: qa.filter((t) => t.outcome.startsWith("answered") && Number(t.attributes["unsupportedClaims"] ?? 0) > 0).length,
    declinedByRetrieval: count(qa, "abstained:retrieval"),
    declinedByModel: count(qa, "abstained:model"),
    declinedByVerification: count(qa, "abstained:verification"),
    clarification: count(qa, "clarification"),
    errors: count(qa, "error"),
    reused: qa.filter((t) => t.attributes["reused"] === true).length,
    p50Ms: percentile(timed, 50),
    p95Ms: percentile(timed, 95),
  };
  const extractions = {
    total: ex.length,
    ok: count(ex, "ok"),
    repaired: count(ex, "ok:repaired"),
    invalid: count(ex, "invalid"),
    errors: count(ex, "error"),
    p50Ms: percentile(ex.filter((t) => t.outcome !== "error").map((t) => t.totalMs), 50),
  };

  const errorsByCode: Record<string, number> = {};
  for (const t of traces) if (t.outcome === "error") errorsByCode[t.error?.code ?? "UNKNOWN"] = (errorsByCode[t.error?.code ?? "UNKNOWN"] ?? 0) + 1;

  const costs = traces.map((t) => t.estCostUsd).filter((c): c is number => c !== null);
  const costUsd = costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 1e4) / 1e4 : null;

  let byUser: Record<string, number> | null = null;
  if (audit.length) {
    byUser = {};
    for (const a of audit) byUser[a.userId] = (byUser[a.userId] ?? 0) + 1;
  }

  const declinedQuestions = audit
    .filter((a): a is Extract<AuditRecord, { type: "qa" }> => a.type === "qa" && a.status === "insufficient_context" && a.content === "full")
    .map((a) => ({ at: a.at, userId: a.userId, question: a.question, decidedBy: a.decidedBy }));

  // The same length of time just before, for trends.
  const span = Date.parse(period.to) - Date.parse(period.from);
  const prevFrom = new Date(Date.parse(period.from) - span).toISOString();
  const prevQa = allTraces.filter((t) => t.operation === "qa" && inPeriod(t.startedAt, prevFrom, period.from));
  const previous = allTraces.some((t) => t.startedAt < period.from)
    ? { questions: prevQa.length, retrievalDeclineRate: rate(count(prevQa, "abstained:retrieval"), prevQa.length) }
    : null;

  const alerts: Alert[] = [];
  for (const [code, n] of Object.entries(errorsByCode)) {
    if (CRITICAL_CODES.has(code)) alerts.push({ level: "critical", message: `${n}× ${code}: the service could not answer at all (model, index or configuration problem).` });
  }
  const ops = traces.length;
  const errorRate = rate(questions.errors + extractions.errors, ops);
  if (errorRate !== null && errorRate > thresholds.maxErrorRate) {
    alerts.push({ level: "warning", message: `Error rate ${pct(errorRate)} (${questions.errors + extractions.errors} of ${ops}) is above ${pct(thresholds.maxErrorRate)}.` });
  }
  if (questions.p95Ms !== null && questions.p95Ms > thresholds.maxP95Ms) {
    alerts.push({ level: "warning", message: `Slowest 5% of questions took over ${secs(questions.p95Ms)}, above the ${secs(thresholds.maxP95Ms)} limit.` });
  }
  const retrievalRate = rate(questions.declinedByRetrieval, questions.total);
  if (retrievalRate !== null && questions.total >= 5 && retrievalRate > thresholds.maxRetrievalDeclineRate) {
    alerts.push({
      level: "notice",
      message: `${pct(retrievalRate)} of questions found no relevant document. People may be asking about documents that aren't loaded: review them with the client.`,
    });
  }
  if (questions.answeredWithUnsupportedClaims > 0) {
    alerts.push({ level: "notice", message: `${questions.answeredWithUnsupportedClaims} answer(s) stated a number or a "not" that their quotes don't contain; check them in the audit log.` });
  }
  if (questions.answeredWithCitationIssues > 0) {
    alerts.push({ level: "notice", message: `${questions.answeredWithCitationIssues} answer(s) included a quote that didn't match the documents; check them in the audit log.` });
  }

  return { from: period.from, to: period.to, questions, extractions, errorsByCode, costUsd, byUser, declinedQuestions, previous, alerts };
}

const pct = (r: number) => `${Math.round(r * 100)}%`;
const secs = (ms: number | null) => (ms === null ? "–" : `${Math.round(ms / 1000)} s`);

/** Short summary without any question or answer text: safe for a chat webhook. */
export function formatSummary(r: Report): string {
  const q = r.questions;
  const lines = [
    `Document assistant, ${r.from.slice(0, 10)}${spanDays(r) > 1 ? ` to ${dayBefore(r.to)}` : ""}`,
    r.alerts.length ? r.alerts.map((a) => `${a.level.toUpperCase()}: ${a.message}`).join("\n") : "No alerts.",
    `Questions: ${q.total}${r.previous ? ` (previous period ${r.previous.questions})` : ""}. Answered ${q.answered}, not in documents ${q.declinedByRetrieval + q.declinedByModel + q.declinedByVerification}, asked to clarify ${q.clarification}, errors ${q.errors}.${q.reused ? ` ${q.reused} repeated an earlier answer.` : ""} Typical time ${secs(q.p50Ms)}, slowest 5% ${secs(q.p95Ms)}.`,
  ];
  if (r.extractions.total) {
    const e = r.extractions;
    lines.push(`Extractions: ${e.total}. OK ${e.ok + e.repaired}${e.repaired ? ` (${e.repaired} after a retry)` : ""}, need review ${e.invalid}, errors ${e.errors}.`);
  }
  if (r.costUsd !== null) lines.push(`Model cost: $${r.costUsd}`);
  return lines.join("\n");
}

/** Full report for the file on disk: the summary plus breakdowns and declined questions. */
export function formatReport(r: Report): string {
  const q = r.questions;
  const out = [`# ${formatSummary(r).split("\n")[0]}`, ""];
  out.push("## Alerts", "", ...(r.alerts.length ? r.alerts.map((a) => `- **${a.level}:** ${a.message}`) : ["None."]), "");
  out.push(
    "## Questions",
    "",
    "| Outcome | Count |",
    "|---|---|",
    `| Answered | ${q.answered} |`,
    `| …of which with a quote that didn't match | ${q.answeredWithCitationIssues} |`,
    `| …of which stating something the quotes don't contain | ${q.answeredWithUnsupportedClaims} |`,
    `| Not in documents: no relevant passage found | ${q.declinedByRetrieval} |`,
    `| Not in documents: model found no answer in the passages | ${q.declinedByModel} |`,
    `| Not in documents: answer's quotes didn't match | ${q.declinedByVerification} |`,
    `| Asked to clarify | ${q.clarification} |`,
    `| Errors | ${q.errors} |`,
    `| **Total** | **${q.total}** |`,
    "",
    `Time per question: typical ${secs(q.p50Ms)}, slowest 5% ${secs(q.p95Ms)}.${q.reused ? ` ${q.reused} question(s) got an earlier checked answer at once; they aren't in these times.` : ""}`,
    "",
  );
  if (r.extractions.total) {
    const e = r.extractions;
    out.push("## Extractions", "", `${e.total} documents: ${e.ok} OK, ${e.repaired} OK after a retry, ${e.invalid} need review, ${e.errors} errors. Typical time ${secs(e.p50Ms)}.`, "");
  }
  if (Object.keys(r.errorsByCode).length) {
    out.push("## Errors by code", "", ...Object.entries(r.errorsByCode).map(([c, n]) => `- ${c}: ${n}`), "");
  }
  if (r.byUser) {
    out.push("## By user (key label)", "", ...Object.entries(r.byUser).sort((a, b) => b[1] - a[1]).map(([u, n]) => `- ${u}: ${n}`), "");
  }
  if (r.declinedQuestions.length) {
    out.push(
      "## Questions the documents didn't answer",
      "",
      "Review these with the client: each is either a missing document, a new test case, or a question that should be declined.",
      "",
      ...r.declinedQuestions.map((d) => `- ${d.at.slice(0, 16).replace("T", " ")} (${d.userId}, ${d.decidedBy ?? "?"}): ${d.question}`),
      "",
    );
  }
  if (r.costUsd !== null) out.push(`Model cost: $${r.costUsd}`, "");
  return out.join("\n");
}

const spanDays = (r: Report) => Math.round((Date.parse(r.to) - Date.parse(r.from)) / 86_400_000);
const dayBefore = (iso: string) => new Date(Date.parse(iso) - 86_400_000).toISOString().slice(0, 10);
