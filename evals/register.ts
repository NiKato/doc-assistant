/**
 * Measures the obligations register against a hand-written list of duties (evals/register.jsonl).
 *   npm run eval:register                          # the model reads every listed document: minutes on a laptop
 *   npm run eval:register -- --only travel         # documents whose name contains "travel"
 *   npm run eval:register -- --from <file>         # score a saved register instead; no model
 *   npm run eval:register -- --list <file> --docs <dir>   # your own documents and list
 *
 * The list for the sample documents was written by one reader (Claude), so treat small differences with care.
 * Nothing is saved to the live register. Results go to evals/results/register-<time>.json.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { MemoryTraceSink } from "../src/observability/trace";
import type { RegisterEntry } from "../src/register/register";
import { createService } from "../src/service";
import { unencrypted } from "../src/storage/storage";
import { scoreRegister, type GoldDocument, type RegisterScore } from "./registerScore";

const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const base = unencrypted(loadConfig());
const gold = (await readFile(opt("--list") ?? "evals/register.jsonl", "utf8"))
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l) as GoldDocument)
  .filter((g) => g.file.includes(opt("--only") ?? ""));

const from = opt("--from");
const saved = from ? (JSON.parse(await readFile(from, "utf8")) as { entries: RegisterEntry[] }).entries : undefined;
const service = createService({ ...base, docsDir: opt("--docs") ?? "data/docs", audit: { ...base.audit, mode: "off" } }, { sink: new MemoryTraceSink() });

const entries: RegisterEntry[] = [];
const scores: RegisterScore[] = [];
let failed = 0;
for (const g of gold) {
  const started = performance.now();
  const entry = saved ? saved.find((e) => e.source === g.file) : await service.previewObligations(g.file);
  if (!entry || entry.error) {
    failed += 1;
    console.log(`✗ ${g.file}: ${entry?.error?.message ?? "not in the saved register"}`);
    continue;
  }
  const s = scoreRegister(g, entry);
  entries.push(entry);
  scores.push(s);
  console.log(`${g.file}: ${s.found.length} of ${s.duties} duties found${saved ? "" : ` (${Math.round((performance.now() - started) / 1000)} s)`}`);
  for (const x of s.pointed) console.log(`    listed as a sentence to check: ${x}`);
  for (const x of s.missed) console.log(`    missed: ${x}`);
  for (const x of s.extra.unlabelled) console.log(`    not a duty, not labelled: ${x}`);
  for (const x of s.mislabelled) console.log(`    a duty labelled as a permission: ${x}`);
  for (const x of [...s.who.wrong.map((w) => `who: ${w}`), ...s.deadline.wrong.map((w) => `deadline: ${w}`)]) console.log(`    ${x}`);
}

const sum = (f: (s: RegisterScore) => number) => scores.reduce((n, s) => n + f(s), 0);
const total = {
  duties: sum((s) => s.duties),
  found: sum((s) => s.found.length),
  pointed: sum((s) => s.pointed.length),
  missed: sum((s) => s.missed.length),
  extraLabelled: sum((s) => s.extra.labelled.length),
  extraUnlabelled: sum((s) => s.extra.unlabelled.length),
  mislabelled: sum((s) => s.mislabelled.length),
  who: `${sum((s) => s.who.right)}/${sum((s) => s.who.of)}`,
  deadline: `${sum((s) => s.deadline.right)}/${sum((s) => s.deadline.of)}`,
};
console.log(`\nDuties: ${total.found} of ${total.duties} found, ${total.pointed} listed to check, ${total.missed} missed`);
console.log(`Lines that are no duty: ${total.extraLabelled} labelled, ${total.extraUnlabelled} not. Duties labelled as permissions: ${total.mislabelled}`);
console.log(`Right, of the duties found: who ${total.who}, deadline ${total.deadline}`);
if (!saved) {
  const file = join("evals/results", `register-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await mkdir("evals/results", { recursive: true });
  await writeFile(file, JSON.stringify({ at: new Date().toISOString(), model: base.llm.model, total, scores, entries }, null, 1));
  console.log(`Saved ${file}`);
}
if (failed) process.exitCode = 1;
