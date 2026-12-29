/**
 * `npm run record:demo`: save what the app really answers, for the public recorded demo (site/demo/).
 * Needs `npm run demo` running in another window, freshly started. Takes a few minutes: what isn't prepared is asked live.
 * Then run `npm run record:questions` for the rest of the demo's questions, and `npm run build:site`.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { parseKeys } from "../../server/config";
import type { QaResult } from "../../src/qa/schema";

const BASE = "http://127.0.0.1:8081";
const demo = JSON.parse(await readFile("demo/demo.json", "utf8")) as { questions: { question: string }[]; change: { file: string; replaces: string } };
const key = parseKeys(process.env["ADMIN_API_KEYS"], "ADMIN_API_KEYS")[0]?.key;
if (!key) throw new Error("No admin key is set. Run: npm run setup");
const questions = [...demo.questions.map((q) => q.question), "Who is the site lead in Toronto?"];

const call = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(BASE + path, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res;
};

/** How long the prepared answers took when the model wrote them, from the demo's own audit log. */
const prepared = new Map<string, number>();
for (const f of await readdir("data/demo/prepare/audit")) {
  for (const line of (await readFile(`data/demo/prepare/audit/${f}`, "utf8")).split("\n").filter(Boolean)) {
    const r = JSON.parse(line) as { traceId: string; latencyMs?: number };
    if (r.latencyMs !== undefined) prepared.set(r.traceId, r.latencyMs);
  }
}

async function record() {
  const answers = [];
  for (const question of questions) {
    const started = performance.now();
    const { reused, ...result } = (await (await call("/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) })).json()) as QaResult;
    const ms = reused ? prepared.get(reused.traceId) : performance.now() - started;
    if (ms === undefined) throw new Error(`No time is known for "${question}". Start the demo again, then record.`);
    if (result.status === "error") throw new Error(`"${question}" failed: ${result.message}`);
    answers.push({ answeredAt: reused?.answeredAt ?? new Date().toISOString(), seconds: Math.round(ms / 1000), result });
    console.log(`  ${question} → ${result.status}${result.status === "answered" ? `: ${result.answer}` : ""} (${Math.round(ms / 1000)} s)`);
  }
  return {
    documents: await (await call("/documents")).json(),
    obligations: await (await call("/obligations")).json(),
    csv: await (await call("/obligations?format=csv")).text(),
    answers,
  };
}

const health = (await (await call("/health")).json()) as { llm: { model: string }; samples: { count: number } };
if (health.samples.count !== 9) throw new Error("The demo has been used already. Start it again, so that the recording begins with the untouched documents.");
console.log("Before the change:");
const before = await record();
await call(`/admin/documents?filename=${encodeURIComponent(demo.change.replaces)}`, { method: "POST", body: await readFile(demo.change.file) });
console.log("After the change:");
const after = await record();
const kinds = await (await call("/extract/kinds")).json();
await writeFile("scripts/site/demo-recorded.json", `${JSON.stringify({ recordedAt: new Date().toISOString(), model: health.llm.model, changed: demo.change.replaces, kinds, before, after }, null, 1)}\n`);
console.log("Saved scripts/site/demo-recorded.json. Now run: npm run record:questions (the rest of the list), then npm run build:site");
