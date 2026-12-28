/**
 * Runs an eval with a hosted Claude model instead of the local one, and says first what it will cost.
 *   npm run eval:cloud                                      # estimate only: nothing is sent
 *   npm run eval:cloud -- --model claude-opus-5-6 --run     # sends the questions and passages; costs money
 *
 * Flags:
 *   --set main|fields|register   which test (default main: evals/dataset.jsonl)
 *   --dataset <file>             main test with a client's own questions; THEIR documents are sent
 *   --only <ids or tags>         a few cases, for a cheap first try
 *   --model <id>                 one of evals/cloud-models.json (prices are kept there, with the date they were checked)
 *   --effort low|medium|high     default: ANTHROPIC_EFFORT
 *   --limit <usd>                send nothing more once about this much is spent (default 3)
 *
 * Only the answering model changes. Search stays as configured, so with Ollama embeddings the index is still made on
 * this machine, and only the question and the passages found for it are sent. Results of the main test go to
 * results/cloud/<model>/, never to the local baseline, and are compared with that baseline case by case.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { loadConfig } from "../src/config";
import { AppError } from "../src/errors";
import { extractionSpecs } from "../src/extraction/schemas";
import type { StructuredLlm } from "../src/llm/structuredLlm";
import { MemoryTraceSink } from "../src/observability/trace";
import { createService } from "../src/service";
import { unencrypted } from "../src/storage/storage";

const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const fail = (message: string): never => {
  console.error(message);
  process.exit(2);
};

interface CloudModel { id: string; input: number; output: number; fallbacks: boolean; note?: string }
const list = JSON.parse(await readFile("evals/cloud-models.json", "utf8")) as { checked: string; source: string; charsPerToken: number; models: CloudModel[] };

const set = opt("--set") ?? "main";
if (!["main", "fields", "register"].includes(set)) fail(`Unknown --set ${set}. Use main, fields or register.`);
const dataset = opt("--dataset") ?? "evals/dataset.jsonl";
if (opt("--dataset") && set !== "main") fail("--dataset goes with the main test only.");
const isDefault = resolve(dataset) === resolve("evals/dataset.jsonl");
const only = opt("--only");
const limit = Number(opt("--limit") ?? 3);
if (!(limit > 0)) fail("--limit must be a number of dollars above 0.");
const base = unencrypted(loadConfig());
const effort = opt("--effort") ?? base.llm.effort;

// ---------------------------------------------------------------- what would be sent

/** Stands in for the model: notes how much text each request holds, and sends nothing. */
const requests: { chars: number; extraction: boolean }[] = [];
const recorder: StructuredLlm = {
  model: "none",
  async generate(req) {
    const chars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0) + JSON.stringify(z.toJSONSchema(req.schema)).length;
    requests.push({ chars, extraction: req.purpose !== "qa.answer" });
    throw new AppError("LLM_INVALID_OUTPUT", "Estimate only.");
  },
};

const readJsonl = async (file: string) => (await readFile(file, "utf8")).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
const datasetDir = dirname(dataset);
const docsDir = set !== "main" || isDefault ? "data/docs" : existsSync(join(datasetDir, "docs")) ? join(datasetDir, "docs") : base.docsDir;

async function recordRequests() {
  const dir = "evals/.index";
  await mkdir(dir, { recursive: true });
  // Offline search without a relevance cutoff: every question reaches the model, which is the most it can cost.
  const service = createService(
    { ...base, docsDir, indexPath: join(dir, "estimate.json"), ingestReportDir: join(dir, "estimate"), embeddings: { provider: "local" },
      retrieval: { ...base.retrieval, minScore: 0 }, extraction: { maxAttempts: 1 }, answerReuse: false, audit: { ...base.audit, mode: "off" } },
    { llm: recorder, sink: new MemoryTraceSink() },
  );
  if (set === "main") {
    if (!existsSync(dataset)) fail(`Dataset not found: ${dataset}`);
    const cases = (await readJsonl(dataset)).filter((c) => !only || only.split(",").some((o) => String(c["id"]).startsWith(o) || (c["tags"] as string[]).includes(o)));
    if (!cases.length) fail(`No case matches --only ${only}.`);
    await service.ingest();
    for (const c of cases) {
      if (c["type"] === "qa") await service.ask(String(c["question"]));
      else {
        const file = String(c["file"]);
        await service.extractFile(c["kind"] as keyof typeof extractionSpecs, existsSync(file) ? file : join(datasetDir, file));
      }
    }
    return cases.length;
  }
  const documents = (await readJsonl(`evals/${set}.jsonl`)).filter((d) => `${String(d["file"])} ${String(d["kind"] ?? "")}`.includes(only ?? ""));
  if (!documents.length) fail(`No document matches --only ${only}.`);
  for (const d of documents) {
    if (set === "fields") await service.extractFile(d["kind"] as keyof typeof extractionSpecs, String(d["file"]));
    else await service.previewObligations(String(d["file"]));
  }
  return documents.length;
}

/**
 * Tokens Claude writes per request, thinking included. Not measured for these questions yet: the low end is about the
 * length of the local model's replies, the high end leaves room for thinking. A run prints the real numbers.
 */
const OUTPUT_TOKENS = { low: 400, high: 3000 };

const cases = await recordRequests();
if (!requests.length) fail("None of these cases reaches the model: nothing to measure.");
const tokensIn = (rs: typeof requests) => rs.reduce((n, r) => n + r.chars, 0) / list.charsPerToken;
const extractions = requests.filter((r) => r.extraction);
// High: every extraction is asked for a second time, with its first reply and the problems added.
const high = { requests: requests.length + extractions.length, input: tokensIn(requests) + tokensIn(extractions) * 1.5 };
const cost = (m: CloudModel, input: number, output: number) => (input * m.input + output * m.output) / 1e6;
const usd = (n: number) => `$${n < 0.1 ? n.toFixed(3) : n.toFixed(2)}`;

console.log(`${set === "main" ? dataset : `evals/${set}.jsonl`}: ${cases} ${set === "main" ? "cases" : "documents"}, ${requests.length} to ${high.requests} requests to the model`);
console.log(`Sent: about ${Math.round(tokensIn(requests)).toLocaleString("en")} tokens (instructions, questions, passages or files from ${set === "fields" ? "evals/fields and data/samples-extract" : docsDir})`);
console.log(`Estimated cost, for ${OUTPUT_TOKENS.low} to ${OUTPUT_TOKENS.high} tokens written per request (an assumption; prices of ${list.checked}):`);
for (const m of list.models) {
  console.log(`  ${m.id.padEnd(18)} ${usd(cost(m, tokensIn(requests), requests.length * OUTPUT_TOKENS.low))} to ${usd(cost(m, high.input, high.requests * OUTPUT_TOKENS.high))}${m.note ? `   ${m.note}` : ""}`);
}

if (!args.includes("--run")) {
  console.log("\nNothing was sent. To run it, add --model <id> --run.");
  process.exit(0);
}

// ---------------------------------------------------------------- the run

const id = opt("--model") ?? fail("Say which model: --model <id>.");
const model = list.models.find((m) => m.id === id) ?? fail(`No price for ${id} in evals/cloud-models.json. Add it with its price (${list.source}).`);

if (base.embeddings.provider === "ollama") {
  const up = await fetch(`${base.embeddings.host}/api/version`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
  if (!up) fail(`Ollama isn't running at ${base.embeddings.host}. It still does the search. Start it and try again; nothing was sent.`);
}
try {
  // Free, and holds no document text: checks the sign-in and the model name before anything else is sent.
  await new Anthropic({ maxRetries: 1, timeout: 15_000 }).models.retrieve(model.id);
} catch (err) {
  const why = err instanceof Anthropic.NotFoundError ? `your account can't use ${model.id}` : err instanceof Error ? err.message : String(err);
  fail(`The Claude API didn't accept the first check: ${why}\nSign in with \`ant auth login\`, or put ANTHROPIC_API_KEY in .env. No question or document was sent.`);
}

console.log(`\nRunning with ${model.id}, effort ${effort}, stopping at about ${usd(limit)}.\n`);
const results = join(isDefault ? "evals/results" : join(datasetDir, "results"), "cloud", model.id);
const localBaseline = join(isDefault ? "evals/results" : join(datasetDir, "results"), "baseline-full.json");
const pass = only ? ["--only", only] : [];
const command =
  set === "main"
    ? ["evals/run.ts", "--dataset", dataset, "--results", results, "--concurrency", "2", "--allow-regressions", ...(existsSync(localBaseline) ? ["--baseline", localBaseline] : []), ...pass]
    : [`evals/${set}.ts`, ...pass];
const child = spawn(process.execPath, ["--import", "tsx", ...command], {
  stdio: "inherit",
  env: {
    ...process.env,
    LLM_PROVIDER: "anthropic",
    ANTHROPIC_MODEL: model.id,
    ANTHROPIC_EFFORT: effort,
    ANTHROPIC_FALLBACKS: model.fallbacks ? "default" : "off",
    ANTHROPIC_SPEND_LIMIT_USD: String(limit),
    PRICE_INPUT_PER_MTOK: String(model.input),
    PRICE_OUTPUT_PER_MTOK: String(model.output),
    // The adapter doesn't use prompt caching.
    PRICE_CACHE_READ_PER_MTOK: "",
    PRICE_CACHE_WRITE_PER_MTOK: "",
  },
});
child.on("exit", (code) => process.exit(code ?? 1));
