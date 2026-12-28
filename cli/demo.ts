/**
 * Start the app ready to show to somebody (docs/DEMO.md is the script to follow).
 *   npm run demo                 # prepare what is missing, then start on port 8081
 *   npm run demo -- --prepare    # only prepare: do this the day before
 *   npm run demo -- --again      # write the prepared answers again
 *
 * The demo has a workspace of its own (data/demo) with fictional documents and the recorded obligations. It is made
 * new at every start, so each demo begins the same, and whatever was added or asked in the last one is gone. Your
 * documents, register, records and logs are never touched.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { parseKeys } from "../server/config";
import { loadConfig } from "../src/config";
import type { PreparedAnswer } from "../src/qa/prepared";
import { QA_SYSTEM_PROMPT } from "../src/qa/prompt";
import { isReusable } from "../src/qa/reuse";
import { createService } from "../src/service";

const DIR = "data/demo";
const ANSWERS = join(DIR, "answers.json");
const SAMPLES_INDEX = join(DIR, "samples-index.json");
const PORT = 8081;

interface DemoQuestion { question: string; expect: string; says?: string }
interface Demo { questions: DemoQuestion[]; change: { file: string; replaces: string; questions: DemoQuestion[] } }
interface Saved { madeFrom: string; answers: PreparedAnswer[] }

const stop = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const args = process.argv.slice(2);
const demo = JSON.parse(await readFile("demo/demo.json", "utf8")) as Demo;

/** Settings for one workspace: everything the app writes goes inside it. */
const workspace = (name: "session" | "prepare") => {
  const dir = join(DIR, name);
  return {
    dir,
    env: {
      ...process.env,
      DOCS_DIR: join(dir, "docs"),
      INDEX_PATH: join(dir, "index.json"),
      REGISTER_PATH: join(dir, "obligations.json"),
      RECORDS_DIR: join(dir, "records"),
      RECORDS_RETENTION_DAYS: "0",
      TRACE_LOG_PATH: join(dir, "traces.jsonl"),
      INGEST_REPORT_DIR: join(dir, "ingest"),
      AUDIT_LOG_DIR: join(dir, "audit"),
      MASTER_KEY_FILE: "", // fictional documents, made new at every start
      AUDIT_LOG_CONTENT: "full",
      AUDIT_RETENTION_DAYS: "0",
      ANSWER_REUSE: "true",
      PREPARED_ANSWERS_PATH: "",
    } as NodeJS.ProcessEnv,
  };
};

/** An empty workspace with the sample documents and their recorded obligations. The index of the untouched samples is kept, to start faster. */
async function fresh(name: "session" | "prepare") {
  const w = workspace(name);
  await rm(w.dir, { recursive: true, force: true });
  await mkdir(w.env["DOCS_DIR"]!, { recursive: true });
  await copyFile(SAMPLES_INDEX, w.env["INDEX_PATH"]!).catch(() => undefined); // none yet: it is made now
  const service = createService(loadConfig(w.env));
  await service.loadSamples();
  await copyFile(w.env["INDEX_PATH"]!, SAMPLES_INDEX);
  return service;
}

// ---------------------------------------------------------------- can it start?

const config = loadConfig();
const admin = parseKeys(process.env["ADMIN_API_KEYS"], "ADMIN_API_KEYS")[0] ?? stop("There is no key to sign in with yet. Run: npm run setup");
const free = await new Promise<boolean>((done) => {
  const probe = createServer().once("error", () => done(false)).once("listening", () => probe.close(() => done(true)));
  probe.listen(PORT, "127.0.0.1");
});
if (!free) stop(`Port ${PORT} is in use, probably by a demo that is still running. Stop it first (Ctrl+C in its window).`);
if (config.llm.provider === "ollama" || config.embeddings.provider === "ollama") {
  const up = await fetch(`${config.llm.ollama.host}/api/version`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
  if (!up) stop(`Ollama isn't running at ${config.llm.ollama.host}. Start it, then try again.`);
}

// ---------------------------------------------------------------- answers

/** Anything that could change an answer, starting with a number to raise when their form changes. If it differs from last time, all are written again. */
const madeFrom = createHash("sha256")
  .update(JSON.stringify([2, demo, await readFile(demo.change.file, "utf8"), config.llm.provider, config.llm.model, config.llm.effort, config.embeddings, config.chunking, config.retrieval, QA_SYSTEM_PROMPT]))
  .digest("hex");
const saved = await readFile(ANSWERS, "utf8").then((t) => JSON.parse(t) as Saved, () => undefined);
const wanted = demo.questions.length + demo.change.questions.length;

if (args.includes("--again") || saved?.madeFrom !== madeFrom) {
  console.log(`Preparing ${wanted} answers with ${config.llm.model}. This is needed once; on a laptop without a graphics card it takes a few minutes.`);
  const answers: PreparedAnswer[] = [];
  const service = await fresh("prepare");
  const prepare = async ({ question, expect, says }: DemoQuestion) => {
    const started = performance.now();
    const result = await service.ask(question, undefined, { fresh: true });
    const seconds = Math.round((performance.now() - started) / 1000);
    // Only what a demo can rely on is kept. The rest is asked live, and said so here rather than found out on stage.
    const right = result.status === expect && isReusable(result) && (!says || (result.status === "answered" && result.answer.includes(says)));
    if (right) answers.push({ documents: await service.documentsVersion(), model: `${config.llm.provider}:${config.llm.model}`, answeredAt: new Date().toISOString(), result });
    console.log(right ? `  ✓ ${question} (${seconds} s)` : `  ✗ ${question} (${seconds} s)\n    Expected ${expect}${says ? ` with "${says}"` : ""}, got ${result.status}. Not kept: it will be asked live.`);
  };
  for (const q of demo.questions) await prepare(q);
  await service.uploadDocument(demo.change.replaces, await readFile(demo.change.file));
  console.log(`  With the changed policy (${demo.change.file}):`);
  for (const q of demo.change.questions) await prepare(q);
  await writeFile(`${ANSWERS}.tmp`, JSON.stringify({ madeFrom, answers } satisfies Saved, null, 1), { mode: 0o600 });
  await rename(`${ANSWERS}.tmp`, ANSWERS);
} else console.log(`${saved.answers.length} of ${wanted} answers are prepared (written by ${config.llm.model}).${saved.answers.length < wanted ? " The others are asked live; to try them again: npm run demo -- --again" : ""}`);

if (args.includes("--prepare")) {
  console.log("\nReady. On the day, run: npm run demo");
  process.exit(0);
}

// ---------------------------------------------------------------- start

await fresh("session");
// Only for a person at a terminal: a script that starts the demo must not change the clipboard.
const copied = process.stdout.isTTY && process.platform === "darwin" && spawnSync("pbcopy", { input: admin.key }).status === 0;
console.log(`
Everything is as at the first start: fictional documents, no changes, empty logs.
  Script:             docs/DEMO.md
  The changed policy: ${demo.change.file}
  Sign in with:       ${copied ? "your admin key, which is on your clipboard" : "your admin key (ADMIN_API_KEYS in .env)"}
Documents added during the demo are deleted when the next one starts.
`);
const child = spawn(process.execPath, ["--import", "tsx", "server/main.ts"], {
  stdio: "inherit",
  env: { ...workspace("session").env, TENANCY: "single", PREPARED_ANSWERS_PATH: ANSWERS, API_HOST: "127.0.0.1", API_PORT: String(PORT) },
});
// Ctrl+C reaches the app too: let it finish its requests, then leave with it.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => signal === "SIGTERM" && child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 0));
