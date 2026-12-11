/**
 * Make sure the configured Ollama models are present, and pin them.
 *   npm run models                 # pull missing models, then check them against the lock file
 *   npm run models -- --no-pull    # check only
 *   npm run models -- --update-lock  # accept the models now installed as the new pinned versions
 *
 * A tag like qwen2.5:7b can point at different weights after an `ollama pull`. The lock file records
 * each model's digest at install time; if it changes, answers may change, so this exits 1 until
 * someone re-runs the eval and accepts the change with --update-lock.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config";

const args = process.argv.slice(2);
const config = loadConfig();
const lockPath = process.env.MODELS_LOCK_PATH ?? join(dirname(config.indexPath), "models.lock.json");
const host = config.llm.ollama.host;

const wanted = [
  config.llm.provider === "ollama" ? config.llm.model : undefined,
  config.embeddings.provider === "ollama" ? config.embeddings.model : undefined,
].filter((m): m is string => !!m);
if (!wanted.length) {
  console.log("No Ollama models configured (cloud providers): nothing to do.");
  process.exit(0);
}

const withTag = (m: string) => (m.includes(":") ? m : `${m}:latest`);

async function installed(): Promise<Map<string, string>> {
  let res: Response;
  try {
    res = await fetch(`${host}/api/tags`);
  } catch {
    console.error(`Cannot reach Ollama at ${host}. Is it running?`);
    process.exit(1);
  }
  const body = (await res.json()) as { models: { name: string; digest: string }[] };
  return new Map(body.models.map((m) => [withTag(m.name), m.digest]));
}

async function pull(model: string) {
  console.log(`Pulling ${model} (this can take a while)…`);
  const res = await fetch(`${host}/api/pull`, { method: "POST", body: JSON.stringify({ model, stream: true }) });
  if (!res.ok || !res.body) throw new Error(`pull ${model}: HTTP ${res.status}`);
  let last = "";
  let buffer = "";
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += Buffer.from(chunk).toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines.filter(Boolean)) {
      const p = JSON.parse(line) as { status?: string; total?: number; completed?: number; error?: string };
      if (p.error) throw new Error(`pull ${model}: ${p.error}`);
      const pct = p.total ? ` ${Math.floor(((p.completed ?? 0) / p.total) * 100)}%` : "";
      const msg = `  ${p.status}${pct}`;
      if (msg !== last && (!pct || pct.endsWith("0%"))) console.log(msg);
      last = msg;
    }
  }
}

let have = await installed();
if (!args.includes("--no-pull")) {
  for (const m of wanted) if (!have.has(withTag(m))) await pull(m);
  have = await installed();
}

const missing = wanted.filter((m) => !have.has(withTag(m)));
if (missing.length) {
  console.error(`Not installed: ${missing.join(", ")}. Run without --no-pull, or: ollama pull ${missing[0]}`);
  process.exit(1);
}

const current = Object.fromEntries(wanted.map((m) => [withTag(m), have.get(withTag(m))!]));
const locked: Record<string, string> = existsSync(lockPath) ? JSON.parse(await readFile(lockPath, "utf8")).models : {};

const changed = Object.entries(current).filter(([m, d]) => locked[m] && locked[m] !== d);
const added = Object.keys(current).filter((m) => !locked[m]);

for (const [m, d] of Object.entries(current)) console.log(`${m}  ${d.slice(0, 12)}${locked[m] === d ? "  (matches lock)" : ""}`);

if (changed.length && !args.includes("--update-lock")) {
  for (const [m, d] of changed) console.error(`CHANGED: ${m} was ${locked[m]!.slice(0, 12)}, now ${d.slice(0, 12)}.`);
  console.error("Answers may differ. Re-run the eval, then accept with: kb models --update-lock");
  process.exit(1);
}

if (added.length || changed.length) {
  await mkdir(dirname(lockPath), { recursive: true });
  await writeFile(lockPath, `${JSON.stringify({ updatedAt: new Date().toISOString(), host, models: { ...locked, ...current } }, null, 2)}\n`);
  console.log(`Pinned in ${lockPath}`);
}
