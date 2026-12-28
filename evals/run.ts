/**
 * Eval harness.
 *   npm run eval                       # full run: retrieval + LLM + extraction
 *   npm run eval -- --retrieval-only   # no LLM calls (works offline with EMBEDDING_PROVIDER=local)
 *   npm run eval -- --only qa-unanswerable --min-pass 0.8
 *   npm run eval -- --dataset evals/clients/acme/dataset.jsonl   # a client's own test set
 *
 * Flags:
 *   --dataset <file>  test cases (default evals/dataset.jsonl)
 *   --docs <dir>      documents to index. Default: data/docs for the built-in dataset; otherwise a docs/ folder
 *                     next to the dataset if there is one, else DOCS_DIR.
 *   --index <file>    where the eval writes its index. Default evals/.index/<dataset>.json.
 *                     Never the configured INDEX_PATH: evals rebuild the index, which would overwrite a live one.
 *   --results <dir>   where results, traces and the baseline live, instead of the folder below.
 *                     `npm run eval:cloud` uses it to keep hosted models apart from the local baseline.
 *
 * Results (and the eval's traces) go to evals/results/ for the built-in dataset, and to
 * <dataset folder>/results/ for any other: client answers stay with the client's folder.
 *
 * Baseline (the last accepted run, per mode: results/baseline-full.json, baseline-retrieval-only.json):
 *   --save-baseline      accept this run as the new baseline (full dataset only, not with --only)
 *   --baseline <file>    compare with another results file instead
 *   --allow-regressions  don't exit 1 when a case that passed in the baseline fails now
 * When a baseline exists, every run is compared with it case by case.
 */
import { existsSync } from "node:fs";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { loadConfig } from "../src/config";
import { extractionSpecs } from "../src/extraction/schemas";
import { JsonlTraceSink, type TraceRecord, type TraceSink } from "../src/observability/trace";
import type { QaResult } from "../src/qa/schema";
import { createService } from "../src/service";
import { unencrypted } from "../src/storage/storage";
import { compareRuns, formatComparison, type RunFile } from "./compare";
import { evidenceRanks, fieldMatches, firstRelevantRank, includesFact, percentile, ratio, sectionMatches } from "./metrics";

// ---------------------------------------------------------------- dataset

const QaCase = z.object({
  id: z.string(),
  type: z.literal("qa"),
  tags: z.array(z.string()),
  question: z.string(),
  expect: z.object({
    status: z.enum(["answered", "insufficient_context", "needs_clarification", "error"]),
    sources: z.array(z.string()).optional(),
    /** Sections the answer needs (e.g. "Page 2" for PDFs). Answers must cite each one; retrieval must surface each one. */
    sections: z.array(z.string()).optional(),
    /** Each fact must appear in the answer; an array lists acceptable alternative phrasings. */
    facts: z.array(z.union([z.string(), z.array(z.string()).min(1)])).optional(),
    forbidden: z.array(z.string()).optional(),
  }),
});
const ExtractionCase = z.object({
  id: z.string(),
  type: z.literal("extraction"),
  tags: z.array(z.string()),
  kind: z.enum(Object.keys(extractionSpecs) as [keyof typeof extractionSpecs]),
  file: z.string(),
  expect: z.record(z.string(), z.unknown()),
});
const EvalCase = z.discriminatedUnion("type", [QaCase, ExtractionCase]);
type EvalCase = z.infer<typeof EvalCase>;

// ---------------------------------------------------------------- args

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const retrievalOnly = flag("--retrieval-only");
const only = opt("--only");
const minPass = opt("--min-pass") ? Number(opt("--min-pass")) : undefined;
const concurrencyArg = opt("--concurrency");
const DEFAULT_DATASET = "evals/dataset.jsonl";
const datasetPath = opt("--dataset") ?? DEFAULT_DATASET;
if (!existsSync(datasetPath)) {
  console.error(`Dataset not found: ${datasetPath}`);
  process.exit(2);
}
const datasetDir = dirname(datasetPath);
const isDefaultDataset = resolve(datasetPath) === resolve(DEFAULT_DATASET);
// Name runs after the folder for client sets (evals/clients/acme/dataset.jsonl -> "acme").
const datasetName = isDefaultDataset
  ? "default"
  : basename(datasetPath, ".jsonl") === "dataset"
    ? basename(resolve(datasetDir))
    : basename(datasetPath, ".jsonl");

// ---------------------------------------------------------------- setup

class TeeSink implements TraceSink {
  readonly byId = new Map<string, TraceRecord>();
  constructor(private readonly inner: TraceSink) {}
  async write(r: TraceRecord) {
    this.byId.set(r.traceId, r);
    await this.inner.write(r);
  }
}

const baseConfig = unencrypted(loadConfig());
const siblingDocs = join(datasetDir, "docs");
// The built-in questions are about the sample documents, whatever DOCS_DIR the app is using.
const docsDir = opt("--docs") ?? (isDefaultDataset ? "data/docs" : existsSync(siblingDocs) ? siblingDocs : baseConfig.docsDir);
const evalIndexPath = opt("--index") ?? join("evals", ".index", `${datasetName}.json`);
if (resolve(evalIndexPath) === resolve(baseConfig.indexPath)) {
  console.error(
    `Refusing to run: the eval index (${evalIndexPath}) is the configured INDEX_PATH.\n` +
      "Evals rebuild their index from scratch, which would overwrite the live one. Pass a different --index.",
  );
  process.exit(2);
}
const resultsDir = opt("--results") ?? (isDefaultDataset ? "evals/results" : join(datasetDir, "results"));
const config = { ...baseConfig, docsDir, indexPath: evalIndexPath, traceLogPath: join(resultsDir, "traces.jsonl"), ingestReportDir: join(resultsDir, "ingest"),
  // Eval questions aren't user activity: keep them out of the audit log.
  audit: { ...baseConfig.audit, mode: "off" as const },
  // Every case measures the model, never an earlier answer.
  answerReuse: false,
};
// A local model serves one request at a time on CPU; parallel requests just queue and time out.
const concurrency = Number(concurrencyArg ?? (config.llm.provider === "ollama" ? 1 : 4));

/** Errors that will repeat identically on every case: stop instead of burning through the dataset. */
const FATAL_CODES = new Set(["LLM_AUTH", "LLM_BAD_REQUEST", "LLM_BUDGET", "LLM_UNAVAILABLE", "CONFIG", "INDEX_MISSING"]);
let abortReason: string | undefined;
const sink = new TeeSink(new JsonlTraceSink(config.traceLogPath));
const service = createService(config, { sink });

const lines = (await readFile(datasetPath, "utf8")).split("\n").filter((l) => l.trim());
const cases = lines
  .map((l, i) => {
    const parsed = EvalCase.safeParse(JSON.parse(l));
    if (!parsed.success) throw new Error(`dataset line ${i + 1}: ${parsed.error.message}`);
    return parsed.data;
  })
  .filter((c) => !only || only.split(",").some((o) => c.id.startsWith(o) || c.tags.includes(o)));

console.log(`Dataset ${datasetPath} (${cases.length} cases) · index ${config.indexPath}`);
console.log(`Ingesting ${config.docsDir} with ${service.embedder.id} …`);
const ingest = await service.ingest();
console.log(
  `  ${ingest.documents} docs, ${ingest.chunks} chunks` +
    (ingest.failures.length ? `, ${ingest.failures.length} failures` : "") +
    (ingest.quarantined.length ? `, ${ingest.quarantined.length} paragraph(s) quarantined as suspected prompt injection` : "") +
    "\n",
);

// ---------------------------------------------------------------- run

interface CaseResult {
  id: string;
  type: EvalCase["type"];
  tags: string[];
  pass: boolean;
  checks: Record<string, boolean | number | null>;
  detail: Record<string, unknown>;
  latencyMs: number | null;
  costUsd: number | null;
  tokens: number;
}

async function runRetrievalCase(c: z.infer<typeof QaCase>): Promise<CaseResult | null> {
  if (!c.question.trim()) return null;
  const retriever = await service.getRetriever();
  const topK = config.retrieval.topK;
  // Look deeper than top-k so we can report *where* missing evidence ranks (tells you what top-k you'd need).
  const deep = await retriever.retrieve(c.question, Math.max(topK, 10));
  const r = { ...deep, hits: deep.hits.slice(0, topK) };
  const sources = r.hits.map((h) => h.chunk.source);
  const rank = c.expect.sources ? firstRelevantRank(sources, c.expect.sources) : null;
  const shouldAbstain = c.expect.status === "insufficient_context";
  // For answerable questions the gate must pass. For unanswerable ones, abstaining at the gate is a
  // bonus (saves an LLM call), not a requirement: the model is the second gate.
  const checks: CaseResult["checks"] = shouldAbstain ? { gateAbstained: !r.sufficient } : { gateCorrect: r.sufficient };
  if (c.expect.sources) {
    checks["hitAtK"] = rank !== null;
    checks["reciprocalRank"] = rank ? 1 / rank : 0;
  }
  // File-level hits can hide a wrong page/section (e.g. page 1 of the right PDF when the answer is on page 2).
  // When a case names its evidence sections, every one must be within top-k.
  let evidenceRank: number | null | undefined;
  if (c.expect.sections) {
    const ranks = evidenceRanks(deep.hits.map((h) => h.chunk), c.expect.sources, c.expect.sections);
    evidenceRank = ranks.some((x) => x === null) ? null : Math.max(...(ranks as number[]));
    checks["sectionsAtK"] = evidenceRank !== null && evidenceRank <= topK;
    checks["evidenceRank"] = evidenceRank;
  }
  const pass = shouldAbstain
    ? true
    : Boolean(checks["hitAtK"] ?? true) && Boolean(checks["gateCorrect"]) && checks["sectionsAtK"] !== false;
  return {
    id: c.id, type: "qa", tags: c.tags, pass, checks,
    detail: {
      topScore: round(r.topScore),
      shouldAbstain,
      top3: r.hits.slice(0, 3).map((h) => `${h.chunk.id} [${h.chunk.section ?? "—"}] ${round(h.score)}`),
      ...(evidenceRank !== undefined ? { evidenceRank: evidenceRank ?? `not in top ${Math.max(topK, 10)}` } : {}),
    },
    latencyMs: null, costUsd: null, tokens: 0,
  };
}

async function runQaCase(c: z.infer<typeof QaCase>): Promise<CaseResult> {
  const res: QaResult = await service.ask(c.question);
  const trace = sink.byId.get(res.traceId);
  const checks: CaseResult["checks"] = { statusCorrect: res.status === c.expect.status };
  const detail: Record<string, unknown> = { status: res.status };

  if (res.status === "answered") {
    detail["answer"] = res.answer;
    detail["citations"] = res.citations.map((ct) => `${ct.chunkId}: "${ct.quote}"`);
    checks["citationsAllValid"] = res.citationIssues.length === 0;
    // Reported, not part of pass/fail: keeps results comparable with earlier baselines. See src/qa/claims.ts.
    checks["claimsSupported"] = res.unsupportedClaims.length === 0;
    if (res.unsupportedClaims.length) detail["unsupportedClaims"] = res.unsupportedClaims.map((u) => `${u.reason} "${u.detail}": ${u.sentence}`);
    if (res.nearby) detail["nearby"] = res.nearby.map((n) => `${n.figure}: ${n.sentence}`);
    if (c.expect.facts) {
      const found = c.expect.facts.filter((f) =>
        (Array.isArray(f) ? f : [f]).some((alt) => includesFact(res.answer, alt)),
      ).length;
      checks["factRecall"] = ratio(found, c.expect.facts.length);
    }
    if (c.expect.forbidden) checks["noForbidden"] = !c.expect.forbidden.some((f) => includesFact(res.answer, f));
    if (c.expect.sources) checks["citedExpectedSource"] = res.citations.some((ct) => c.expect.sources!.includes(ct.source));
    // Every section the answer needs must be cited at least once: a multi-part answer whose second
    // fact has no citation is not fully grounded, even if the fact happens to be right.
    if (c.expect.sections)
      checks["citedAllSections"] = c.expect.sections.every((s) => res.citations.some((ct) => sectionMatches(ct.section, s)));
  } else if (res.status === "insufficient_context") {
    detail["reason"] = res.reason;
    detail["decidedBy"] = res.decidedBy;
  } else if (res.status === "needs_clarification") {
    detail["clarifyingQuestion"] = res.clarifyingQuestion;
  } else {
    detail["error"] = `${res.code}: ${res.message}`;
    detail["errorCode"] = res.code;
  }

  const pass =
    checks["statusCorrect"] === true &&
    (c.expect.status !== "answered" ||
      (checks["factRecall"] === undefined || checks["factRecall"] === 1) &&
        checks["noForbidden"] !== false &&
        checks["citedExpectedSource"] !== false &&
        checks["citedAllSections"] !== false);

  return {
    id: c.id, type: "qa", tags: c.tags, pass, checks, detail,
    latencyMs: trace?.totalMs ?? null,
    costUsd: trace?.estCostUsd ?? null,
    tokens: trace ? trace.usage.inputTokens + trace.usage.outputTokens : 0,
  };
}

async function runExtractionCase(c: z.infer<typeof ExtractionCase>): Promise<CaseResult> {
  // Paths are relative to the working directory; for client sets, relative to the dataset's folder also works.
  const file = existsSync(c.file) ? c.file : join(datasetDir, c.file);
  const res = await service.extractFile(c.kind, file);
  const trace = sink.byId.get(res.traceId);
  const checks: CaseResult["checks"] = { statusOk: res.status === "ok", attempts: res.attempts };
  const detail: Record<string, unknown> = { status: res.status };
  if (res.status !== "error") {
    const data = res.data as Record<string, unknown>;
    detail["data"] = data;
    for (const [field, expected] of Object.entries(c.expect)) {
      if (field === "min_obligations") {
        checks[field] = Array.isArray(data["obligations"]) && data["obligations"].length >= Number(expected);
      } else {
        checks[field] = fieldMatches(data[field], expected);
      }
    }
    if (res.status === "invalid") detail["issues"] = res.issues;
  } else {
    detail["error"] = `${res.code}: ${res.message}`;
    detail["errorCode"] = res.code;
  }
  const pass = Object.entries(checks).every(([k, v]) => k === "attempts" || v === true);
  return {
    id: c.id, type: "extraction", tags: c.tags, pass, checks, detail,
    latencyMs: trace?.totalMs ?? null, costUsd: trace?.estCostUsd ?? null,
    tokens: trace ? trace.usage.inputTokens + trace.usage.outputTokens : 0,
  };
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length && !abortReason) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

let done = 0;
const results = (
  await pool(cases, retrievalOnly ? 1 : concurrency, async (c): Promise<CaseResult | null> => {
    if (retrievalOnly) return c.type === "qa" ? runRetrievalCase(c) : null;
    const r = c.type === "qa" ? await runQaCase(c) : await runExtractionCase(c);
    done += 1;
    process.stderr.write(`  [${done}/${cases.length}] ${r.pass ? "pass" : "FAIL"} ${r.id}${r.latencyMs !== null ? ` (${(r.latencyMs / 1000).toFixed(1)}s)` : ""}\n`);
    const code = typeof r.detail["errorCode"] === "string" ? r.detail["errorCode"] : undefined;
    if (code && FATAL_CODES.has(code)) abortReason = String(r.detail["error"]);
    return r;
  })
).filter((r): r is CaseResult => r != null);

// ---------------------------------------------------------------- report

for (const r of results) {
  const checks = Object.entries(r.checks).map(([k, v]) => `${k}=${typeof v === "number" ? round(v) : v}`).join(" ");
  const perf = r.latencyMs !== null ? `  ${r.latencyMs}ms${r.costUsd !== null ? ` $${r.costUsd.toFixed(4)}` : ""}` : "";
  console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.id.padEnd(30)} ${checks}${perf}`);
  if (!r.pass || retrievalOnly) console.log(`      ${JSON.stringify(r.detail).slice(0, 400)}`);
}

const qa = results.filter((r) => r.type === "qa");
const summary: Record<string, unknown> = {
  mode: retrievalOnly ? "retrieval-only" : "full",
  dataset: datasetPath,
  docsDir: config.docsDir,
  embedder: service.embedder.id,
  model: retrievalOnly ? null : `${config.llm.provider}:${config.llm.model}`,
  cases: results.length,
  passRate: ratio(results.filter((r) => r.pass).length, results.length),
};

if (retrievalOnly) {
  const withSources = qa.filter((r) => r.checks["hitAtK"] !== undefined);
  summary["recallAtK"] = ratio(withSources.filter((r) => r.checks["hitAtK"] === true).length, withSources.length);
  summary["mrr"] = ratio(withSources.reduce((s, r) => s + Number(r.checks["reciprocalRank"] ?? 0), 0), withSources.length);
  const withSections = qa.filter((r) => r.checks["sectionsAtK"] !== undefined);
  summary["sectionRecallAtK"] = ratio(withSections.filter((r) => r.checks["sectionsAtK"] === true).length, withSections.length);
  // How many cases have all their evidence within the top 1 / 3 / 5 / 10: answers "what top-k do we need?" offline.
  const evRanks = withSections.map((r) => r.checks["evidenceRank"]);
  const within = (k: number) => evRanks.filter((x) => typeof x === "number" && x <= k).length;
  summary["evidenceWithin"] = {
    cases: withSections.length,
    top1: within(1),
    top3: within(3),
    top5: within(5),
    top10: within(10),
    deeperOrMissing: withSections.filter((r) => typeof r.checks["evidenceRank"] !== "number").map((r) => r.id),
  };
  const answerableScores = qa.filter((r) => !r.detail["shouldAbstain"]).map((r) => Number(r.detail["topScore"]));
  const unanswerableScores = qa.filter((r) => r.detail["shouldAbstain"]).map((r) => Number(r.detail["topScore"]));
  summary["gate"] = {
    minScore: (await service.getRetriever()).minScore,
    lowestAnswerableTopScore: Math.min(...answerableScores),
    highestUnanswerableTopScore: Math.max(...unanswerableScores),
    falseAbstentions: qa.filter((r) => !r.detail["shouldAbstain"] && r.checks["gateCorrect"] === false).map((r) => r.id),
    unanswerablePassedToLlm: qa.filter((r) => r.detail["shouldAbstain"] && r.checks["gateAbstained"] === false).map((r) => r.id),
  };
} else {
  const expectedStatus = new Map(cases.flatMap((c) => (c.type === "qa" ? [[c.id, c.expect.status] as const] : [])));
  const shouldAbstain = qa.filter((r) => expectedStatus.get(r.id) === "insufficient_context");
  const shouldAnswer = qa.filter((r) => expectedStatus.get(r.id) === "answered");
  const answered = qa.filter((r) => r.detail["status"] === "answered");
  const latencies = results.flatMap((r) => (r.latencyMs === null ? [] : [r.latencyMs]));
  const costs = results.flatMap((r) => (r.costUsd === null ? [] : [r.costUsd]));
  summary["abstentionRecall"] = ratio(shouldAbstain.filter((r) => r.detail["status"] === "insufficient_context").length, shouldAbstain.length);
  summary["falseAbstentionRate"] = ratio(shouldAnswer.filter((r) => r.detail["status"] === "insufficient_context").length, shouldAnswer.length);
  summary["citationValidity"] = ratio(answered.filter((r) => r.checks["citationsAllValid"] === true).length, answered.length);
  summary["claimSupportRate"] = ratio(answered.filter((r) => r.checks["claimsSupported"] === true).length, answered.length);
  summary["latencyMs"] = { p50: percentile(latencies, 50), p95: percentile(latencies, 95) };
  const traces = [...sink.byId.values()];
  summary["tokens"] = {
    input: traces.reduce((s, t) => s + t.usage.inputTokens, 0),
    output: traces.reduce((s, t) => s + t.usage.outputTokens, 0),
  };
  const fallbacks = traces.filter((t) => t.attributes["servedByFallback"]).length;
  if (fallbacks) summary["servedByFallback"] = fallbacks;
  summary["totalTokens"] = results.reduce((s, r) => s + r.tokens, 0);
  summary["estCostUsd"] = costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 1e4) / 1e4 : null;
  const tags = [...new Set(results.flatMap((r) => r.tags))];
  summary["passRateByTag"] = Object.fromEntries(
    tags.map((t) => {
      const rs = results.filter((r) => r.tags.includes(t));
      return [t, `${rs.filter((r) => r.pass).length}/${rs.length}`];
    }),
  );
}

if (abortReason) {
  summary["aborted"] = `Stopped after ${results.length}/${cases.length} cases on a non-recoverable error — ${abortReason}`;
  process.exitCode = 1;
}
console.log(`\n${JSON.stringify(summary, null, 2)}`);
await mkdir(resultsDir, { recursive: true });

// ---------------------------------------------------------------- baseline

const baselinePath = opt("--baseline") ?? join(resultsDir, `baseline-${String(summary["mode"])}.json`);
let comparison: ReturnType<typeof compareRuns> | undefined;
if (existsSync(baselinePath)) {
  const baseline = JSON.parse(await readFile(baselinePath, "utf8")) as RunFile;
  comparison = compareRuns(baseline, { summary, results }, { partial: !!only || !!abortReason });
  console.log(`\n${formatComparison(comparison, baselinePath)}`);
} else {
  console.log(`\nNo baseline yet (${baselinePath}). Accept a good run with --save-baseline.`);
}

const outPath = `${resultsDir}/${new Date().toISOString().replace(/[:.]/g, "-")}-${summary["mode"]}.json`;
await writeFile(outPath, JSON.stringify({ summary, results, ...(comparison ? { comparison: { baseline: baselinePath, ...comparison } } : {}) }, null, 2));
console.log(`\nWrote ${outPath}`);

if (flag("--save-baseline")) {
  if (only || abortReason) {
    console.error("Not saved as baseline: a baseline must be a complete run (no --only, not aborted).");
    process.exitCode = 1;
  } else {
    await writeFile(baselinePath, JSON.stringify({ summary, results, acceptedAt: new Date().toISOString(), from: outPath }, null, 2));
    console.log(`Saved as baseline: ${baselinePath}`);
  }
} else if (comparison?.broken.length && !flag("--allow-regressions")) {
  console.error(`${comparison.broken.length} case(s) passed in the baseline and fail now. Investigate, or accept with --save-baseline.`);
  process.exitCode = 1;
}

if (minPass !== undefined && Number(summary["passRate"]) < minPass) {
  console.error(`Pass rate ${String(summary["passRate"])} < required ${minPass}`);
  process.exitCode = 1;
}

function round(n: number) {
  return Math.round(n * 1000) / 1000;
}
