/**
 * Replays the claim check (src/qa/claims.ts) over answers saved in eval results files, without calling a
 * model: what would it have flagged? Run: npx tsx scripts/replay-claims.ts [results files…]
 * Default: every *-full.json under evals/results and evals/clients/<name>/results.
 */
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";
import { findUnsupportedClaims } from "../src/qa/claims";

const files = process.argv.slice(2).length ? process.argv.slice(2) : globSync("evals/{results,clients/*/results}/*-full.json").sort();
const questions = new Map<string, string>();
let answers = 0;
const unique = new Map<string, { id: string; flags: ReturnType<typeof findUnsupportedClaims>; runs: number }>();
for (const f of files) {
  const run = JSON.parse(readFileSync(f, "utf8")) as { summary: { dataset?: string }; results: { id: string; detail: Record<string, unknown> }[] };
  const ds = run.summary.dataset ?? "evals/dataset.jsonl";
  for (const line of readFileSync(ds, "utf8").split("\n").filter((l) => l.trim())) {
    const c = JSON.parse(line) as { id: string; question?: string };
    if (c.question) questions.set(`${ds}#${c.id}`, c.question);
  }
  for (const r of run.results) {
    const d = r.detail;
    if (d["status"] !== "answered" || typeof d["answer"] !== "string") continue;
    answers += 1;
    const quotes = ((d["citations"] as string[]) ?? []).map((s) => ({ quote: s.slice(s.indexOf(': "') + 3, -1) }));
    const key = `${r.id}\n${d["answer"]}`;
    const prev = unique.get(key);
    if (prev) prev.runs += 1;
    else unique.set(key, { id: r.id, flags: findUnsupportedClaims(d["answer"], quotes, questions.get(`${ds}#${r.id}`) ?? ""), runs: 1 });
  }
}
const flagged = [...unique.values()].filter((u) => u.flags.length);
console.log(`${files.length} results files, ${answers} answered cases, ${unique.size} distinct answers, ${flagged.length} flagged\n`);
for (const [key, u] of unique) {
  if (!u.flags.length) continue;
  console.log(`${u.id} (${u.runs} run${u.runs > 1 ? "s" : ""}): ${key.split("\n")[1]}`);
  for (const fl of u.flags) console.log(`   ⚑ ${fl.reason} "${fl.detail}"`);
}
