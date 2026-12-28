/**
 * Measures the contract and invoice templates, field by field, against hand-written values (evals/fields.jsonl).
 *   npm run eval:fields                          # the model reads all six documents: minutes on a laptop
 *   npm run eval:fields -- --only invoice        # documents whose name or kind contains "invoice"
 *   npm run eval:fields -- --from <file>         # check and score a saved run again; no model
 *   npm run eval:fields -- --list <file>         # your own documents and values
 *
 * The documents are fictional and were written to be tricky (no date, no total, German, two dates); the expected
 * values were written by the same author (Claude). Exits with 1 if a wrong value is shown as checked.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { loadConfig } from "../src/config";
import { fieldReport, tidyQuotes, type CustomRecord } from "../src/extraction/fields";
import { extractionSpecs } from "../src/extraction/schemas";
import { parseDocumentBytes } from "../src/ingest/loaders";
import { MemoryTraceSink } from "../src/observability/trace";
import { createService, documentText } from "../src/service";
import { unencrypted } from "../src/storage/storage";
import { scoreFields, type FieldScore, type GoldRecord } from "./fieldsScore";

const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const base = unencrypted(loadConfig());
const only = opt("--only") ?? "";
const gold = (await readFile(opt("--list") ?? "evals/fields.jsonl", "utf8"))
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l) as GoldRecord)
  .filter((g) => `${g.file} ${g.kind}`.includes(only));

interface Run { file: string; seconds: number; attempts: number; status: string; data: CustomRecord }
const from = opt("--from");
const saved = from ? (JSON.parse(await readFile(from, "utf8")) as { runs: Run[] }).runs : undefined;
const service = createService({ ...base, audit: { ...base.audit, mode: "off" } }, { sink: new MemoryTraceSink() });

const runs: Run[] = [];
const scores: FieldScore[] = [];
let failed = 0;
for (const g of gold) {
  const spec = extractionSpecs[g.kind];
  const text = documentText(await parseDocumentBytes(await readFile(g.file), basename(g.file)));
  let run = saved?.find((r) => r.file === g.file);
  if (!saved) {
    const started = performance.now();
    const r = await service.extractFile(g.kind, g.file);
    if (r.status === "error") console.log(`✗ ${g.file}: ${r.message}`);
    else run = { file: g.file, seconds: Math.round((performance.now() - started) / 1000), attempts: r.attempts, status: r.status, data: r.data as CustomRecord };
  }
  if (!run) {
    failed += 1;
    continue;
  }
  // On a saved run this applies today's code to the model's output of then.
  const data = tidyQuotes(spec.fields, run.data, text);
  const s = scoreFields(g, spec.fields, data, fieldReport(spec.fields, data, text));
  runs.push(run);
  scores.push(...s);
  console.log(`${g.file}: ${s.filter((x) => x.outcome === "right").length} of ${s.length} fields right (${run.status}, ${run.attempts} attempt${run.attempts > 1 ? "s" : ""}, ${run.seconds} s)`);
  for (const x of s) {
    if (x.outcome !== "right") console.log(`    ${x.outcome}${x.pointed ? " but pointed out" : ""}: ${x.field} = ${JSON.stringify(x.got)}, expected ${JSON.stringify(g.expect[x.field])}`);
    else if (x.falseAlarm) console.log(`    right, but marked: ${x.field} = ${JSON.stringify(x.got)}`);
  }
}

const count = (o: FieldScore["outcome"]) => scores.filter((s) => s.outcome === o).length;
const total = { fields: scores.length, right: count("right"), missed: count("missed"), pointed: scores.filter((s) => s.pointed).length, caught: count("caught"), slipped: count("slipped"), falseAlarms: scores.filter((s) => s.falseAlarm).length };
console.log(`\nFields: ${total.right} of ${total.fields} right, ${total.missed} missed (${total.pointed} of them pointed out), ${total.caught} wrong and marked, ${total.slipped} wrong but shown as checked`);
console.log(`Right values marked for a second look: ${total.falseAlarms}`);
if (!saved) {
  const file = join("evals/results", `fields-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await mkdir("evals/results", { recursive: true });
  await writeFile(file, JSON.stringify({ at: new Date().toISOString(), model: base.llm.model, total, scores, runs }, null, 1));
  console.log(`Saved ${file}`);
}
if (failed || total.slipped) process.exitCode = 1;
