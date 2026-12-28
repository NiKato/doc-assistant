/**
 * Review the audit log.
 *   npm run audit                                  # today, summary + every entry
 *   npm run audit -- --since 2026-12-01            # from a date (inclusive) to today
 *   npm run audit -- --status insufficient_context # e.g. the weekly "what couldn't it answer?" review
 *   npm run audit -- --user anna --type qa
 *   npm run audit -- --json                        # raw records, for jq or a spreadsheet
 */
import { loadConfig } from "../src/config";
import { type AuditRecord, readAuditRecords } from "../src/observability/audit";
import { storageOrExit } from "./storage";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const today = new Date().toISOString().slice(0, 10);
const since = opt("--since") ?? today;
const until = opt("--until") ?? today;

const storage = await storageOrExit(loadConfig());
const records: AuditRecord[] = await readAuditRecords(storage.folder("audit"), {
  since,
  until,
  status: opt("--status"),
  userId: opt("--user"),
  type: opt("--type") as AuditRecord["type"] | undefined,
});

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
console.log(`  by outcome: ${count((r) => (r.type === "extract" ? `extract:${r.status}` : r.type === "document" || r.type === "register" || r.type === "record" ? `${r.type}:${r.action}` : r.decidedBy ? `${r.status}(${r.decidedBy})` : r.status))}`);
console.log(`  by user:    ${count((r) => r.userId)}\n`);

for (const r of records) {
  const head = `${r.at.slice(0, 19).replace("T", " ")}  ${r.userId.padEnd(12)} ${r.type === "qa" ? r.status : `${r.type}:${r.type === "document" || r.type === "register" || r.type === "record" ? r.action : r.status}`}`;
  if (r.type === "qa") {
    console.log(`${head}\n  Q: ${r.question}`);
    if (r.answer) console.log(`  A: ${r.answer}`);
    for (const c of r.citations) console.log(`     ↳ ${c.source}${c.section ? ` [${c.section}]` : ""}${r.textRemoved ? "" : `: "${c.quote}"`}`);
    if (!r.textRemoved) for (const c of r.rejectedCitations) console.log(`     ✗ rejected ${c.chunkId} (${c.problem}): "${c.quote}"`);
    if (!r.textRemoved) for (const u of r.unsupportedClaims ?? []) console.log(`     ⚑ not in the quotes (${u.reason} "${u.detail}"): ${u.sentence}`);
    if (r.clarifyingQuestion) console.log(`  Asked back: ${r.clarifyingQuestion}`);
    if (r.declineReason) console.log(`  Declined (${r.decidedBy}): ${r.declineReason}`);
    if (r.error) console.log(`  Error ${r.error.code}: ${r.error.message}`);
  } else if (r.type === "document") {
    console.log(`${head}  ${r.source}${r.status === "error" ? "  (failed)" : ""}`);
    if (r.error) console.log(`  Error ${r.error.code}: ${r.error.message}`);
  } else if (r.type === "record") {
    console.log(`${head}  ${r.file}${r.reason ? `  (${r.reason})` : ""}`);
    if (r.field && !r.textRemoved) console.log(`  ${r.field}: ${r.from ?? "(empty)"} → ${r.to ?? "(empty)"}`);
  } else if (r.type === "register") {
    console.log(r.textRemoved ? `${head}  ${r.source}` : `${head}  ${r.source}\n  Line: ${r.who ? `${r.who}: ` : ""}${r.requirement}${r.deadline ? ` (${r.deadline})` : ""}\n     ↳ "${r.quote}"`);
  } else {
    console.log(`${head}  ${r.file?.name ?? `text (${r.input?.chars} chars)`}  attempts=${r.attempts}`);
    for (const i of r.issues) console.log(`  issue: ${i}`);
    if (r.error) console.log(`  Error ${r.error.code}: ${r.error.message}`);
  }
  if (r.textRemoved) console.log("  Text removed: its document was deleted for good");
  console.log(`  trace ${r.traceId} · index ${"indexVersion" in r ? r.indexVersion : "-"} · ${r.latencyMs} ms\n`);
}
