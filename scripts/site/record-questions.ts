/**
 * `npm run record:questions`: have the model answer the questions in scripts/site/demo-questions.json that aren't in the
 * recorded demo yet, and add what it says. Needs the model, not a running app. About half a minute a question on a laptop.
 * Then run `npm run build:site`.
 *
 * After the policy change, only questions whose search finds the changed document are asked again. For the others the
 * model would read exactly the same passages, so the page keeps their first answer.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config";
import type { QaResult } from "../../src/qa/schema";
import { createService } from "../../src/service";
import type { DemoQuestion, RecordedAnswer } from "./demo-page";

const FILE = "scripts/site/demo-recorded.json";
const recording = JSON.parse(await readFile(FILE, "utf8")) as { model: string; changed: string; before: { answers: RecordedAnswer[] }; after: { answers: RecordedAnswer[] } };
const questions = JSON.parse(await readFile("scripts/site/demo-questions.json", "utf8")) as DemoQuestion[];
const change = (JSON.parse(await readFile("demo/demo.json", "utf8")) as { change: { file: string } }).change;

const dir = await mkdtemp(join(tmpdir(), "katodoc-record-"));
const service = createService(
  loadConfig({
    ...process.env, TENANCY: "single", MASTER_KEY_FILE: "", PREPARED_ANSWERS_PATH: "", ANSWER_REUSE: "false", AUDIT_LOG_CONTENT: "off",
    DOCS_DIR: join(dir, "docs"), INDEX_PATH: join(dir, "index.json"), REGISTER_PATH: join(dir, "obligations.json"), RECORDS_DIR: join(dir, "records"),
    TRACE_LOG_PATH: join(dir, "traces.jsonl"), INGEST_REPORT_DIR: join(dir, "ingest"), AUDIT_LOG_DIR: join(dir, "audit"),
  }),
);

/** Only a right answer that passed every check is published. The others are named here, and not in the demo. */
const isRight = (r: QaResult, { expect, says = [] }: DemoQuestion) =>
  r.status === expect &&
  (r.status !== "answered" ||
    (r.citationIssues.length === 0 && r.unsupportedClaims.length === 0 && says.every((s) => s.split("|").some((t) => r.answer.toLowerCase().includes(t.toLowerCase())))));

let left = 0;
async function record(into: RecordedAnswer[], list: DemoQuestion[]) {
  for (const q of list) {
    const started = performance.now();
    const result = await service.ask(q.question);
    const seconds = Math.round((performance.now() - started) / 1000);
    const right = isRight(result, q);
    const said = result.status === "answered" ? result.answer : result.status === "insufficient_context" ? result.reason : result.status === "needs_clarification" ? result.clarifyingQuestion : result.message;
    console.log(`  ${right ? "✓" : "✗"} ${q.question} (${seconds} s)\n      ${result.status}: ${said}`);
    if (!right) {
      left++;
      if (result.status === "answered") console.log(`      rejected quotes: ${JSON.stringify(result.citationIssues)}, not in the quotes: ${JSON.stringify(result.unsupportedClaims)}`);
      continue;
    }
    into.push({ answeredAt: new Date().toISOString(), seconds, result });
    await writeFile(FILE, `${JSON.stringify(recording, null, 1)}\n`);
  }
}
const missing = (from: RecordedAnswer[]) => questions.filter((q) => !from.some((a) => a.result.question === q.question));

try {
  await service.loadSamples();
  console.log("Before the change:");
  await record(recording.before.answers, missing(recording.before.answers));
  await service.uploadDocument(recording.changed, await readFile(change.file));
  console.log("After the change:");
  const touched = recording.before.answers.filter((a) => a.result.retrieved.some((p) => p.source === recording.changed)).map((a) => a.result.question);
  await record(recording.after.answers, missing(recording.after.answers).filter((q) => touched.includes(q.question)));
  console.log(left ? `${left} not saved (✗): reword the question or take it out of demo-questions.json.` : "Everything is recorded.");
  console.log("Now run: npm run build:site");
} finally {
  await rm(dir, { recursive: true, force: true });
}
