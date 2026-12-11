/**
 * Compare an eval run with an accepted baseline, case by case. "27/29 → 27/29" can hide one case
 * fixed and another broken; this shows both.
 */

export interface CaseResult {
  id: string;
  pass: boolean;
}

export interface RunFile {
  summary: Record<string, unknown>;
  results: CaseResult[];
}

export interface Comparison {
  /** Failed in the baseline, pass now. */
  fixed: string[];
  /** Passed in the baseline, fail now: regressions. */
  broken: string[];
  stillFailing: string[];
  /** In this run, not in the baseline. */
  added: { id: string; pass: boolean }[];
  /** In the baseline, not in this run (only reported for full runs, not --only). */
  missing: string[];
  passRate: { baseline: number | null; now: number | null };
  /** Settings that differ between the runs (model, embedder, dataset…): the likely cause of changes. */
  settingsChanged: { key: string; baseline: unknown; now: unknown }[];
}

const SETTINGS = ["mode", "dataset", "embedder", "model"] as const;

export function compareRuns(baseline: RunFile, now: RunFile, opts: { partial?: boolean } = {}): Comparison {
  const before = new Map(baseline.results.map((r) => [r.id, r.pass]));
  const after = new Map(now.results.map((r) => [r.id, r.pass]));
  const c: Comparison = {
    fixed: [],
    broken: [],
    stillFailing: [],
    added: [],
    missing: [],
    passRate: { baseline: num(baseline.summary["passRate"]), now: num(now.summary["passRate"]) },
    settingsChanged: SETTINGS.filter((k) => JSON.stringify(baseline.summary[k]) !== JSON.stringify(now.summary[k])).map((k) => ({
      key: k,
      baseline: baseline.summary[k],
      now: now.summary[k],
    })),
  };
  for (const [id, pass] of after) {
    if (!before.has(id)) c.added.push({ id, pass });
    else if (before.get(id) && !pass) c.broken.push(id);
    else if (!before.get(id) && pass) c.fixed.push(id);
    else if (!pass) c.stillFailing.push(id);
  }
  if (!opts.partial) for (const id of before.keys()) if (!after.has(id)) c.missing.push(id);
  return c;
}

const num = (v: unknown) => (typeof v === "number" ? v : null);

export function formatComparison(c: Comparison, baselinePath: string): string {
  const pr = (v: number | null) => (v === null ? "–" : `${Math.round(v * 1000) / 10}%`);
  const lines = [`Compared with baseline ${baselinePath}: pass rate ${pr(c.passRate.baseline)} → ${pr(c.passRate.now)}`];
  for (const s of c.settingsChanged) lines.push(`  setting changed: ${s.key} ${JSON.stringify(s.baseline)} → ${JSON.stringify(s.now)}`);
  if (c.broken.length) lines.push(`  BROKEN (passed before, fail now): ${c.broken.join(", ")}`);
  if (c.fixed.length) lines.push(`  fixed: ${c.fixed.join(", ")}`);
  if (c.stillFailing.length) lines.push(`  still failing: ${c.stillFailing.join(", ")}`);
  if (c.added.length) lines.push(`  new cases: ${c.added.map((a) => `${a.id} (${a.pass ? "pass" : "FAIL"})`).join(", ")}`);
  if (c.missing.length) lines.push(`  not in this run: ${c.missing.join(", ")}`);
  if (!c.broken.length && !c.fixed.length && !c.added.length && !c.missing.length) lines.push("  no case changed");
  return lines.join("\n");
}
