/**
 * Review the audit log.
 *   npm run audit                                  # today, summary + every entry
 *   npm run audit -- --since 2026-12-01            # from a date (inclusive) to today
 *   npm run audit -- --status insufficient_context # e.g. the weekly "what couldn't it answer?" review
 *   npm run audit -- --user anna --type qa
 *   npm run audit -- --json                        # raw records, for jq or a spreadsheet
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import type { AuditRecord } from "../src/observability/audit";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const today = new Date().toISOString().slice(0, 10);
const since = opt("--since") ?? today;
const until = opt("--until") ?? today;
const filters = { status: opt("--status"), user: opt("--user"), type: opt("--type") };

const { audit } = loadConfig();
let files: string[] = [];
try {
  files = (await readdir(audit.dir)).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n.slice(0, 10) >= since && n.slice(0, 10) <= until).sort();
} catch {
  console.error(`No audit log at ${audit.dir} (AUDIT_LOG_CONTENT=${audit.mode}).`);
  process.exit(1);
}

const records: AuditRecord[] = [];
for (const f of files) {
  for (const line of (await readFile(join(audit.dir, f), "utf8")).split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as AuditRecord;
    if (filters.status && r.status !== filters.status) continue;
    if (filters.user && r.userId !== filters.user) continue;
    if (filters.type && r.type !== filters.type) continue;
    records.push(r);
  }
}

if (args.includes("--json")) {
  for (const r of records) console.log(JSON.stringify(r));
  process.exit(0);
}

const count = (key: (r: AuditRecord) => string) => {
  const m = new Map<string, number>();
  for (const r of records) m.set(key(r), (m.get(key(r)) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
};
console.log(`Audit ${since}…${until}: ${records.length} entries`);
console.log(`  by outcome: ${count((r) => (r.type === "extract" ? `extract:${r.status}` : r.decidedBy ? `${r.status}(${r.decidedBy})` : r.status))}`);
console.log(`  by user:    ${count((r) => r.userId)}\n`);

for (const r of records) {
  const head = `${r.at.slice(0, 19).replace("T", " ")}  ${r.userId.padEnd(12)} ${r.type === "qa" ? r.status : `extract:${r.status}`}`;
  if (r.type === "qa") {
    console.log(`${head}\n  Q: ${r.question}`);
    if (r.answer) console.log(`  A: ${r.answer}`);
    for (const c of r.citations) console.log(`     ↳ ${c.source}${c.section ? ` [${c.section}]` : ""}: "${c.quote}"`);
    for (const c of r.rejectedCitations) console.log(`     ✗ rejected ${c.chunkId} (${c.problem}): "${c.quote}"`);
    if (r.clarifyingQuestion) console.log(`  Asked back: ${r.clarifyingQuestion}`);
    if (r.declineReason) console.log(`  Declined (${r.decidedBy}): ${r.declineReason}`);
    if (r.error) console.log(`  Error ${r.error.code}: ${r.error.message}`);
  } else {
    console.log(`${head}  ${r.file?.name ?? `text (${r.input?.chars} chars)`}  attempts=${r.attempts}`);
    for (const i of r.issues) console.log(`  issue: ${i}`);
    if (r.error) console.log(`  Error ${r.error.code}: ${r.error.message}`);
  }
  console.log(`  trace ${r.traceId} · index ${"indexVersion" in r ? r.indexVersion : "-"} · ${r.latencyMs} ms\n`);
}
