/**
 * Operations report. Run it daily (cron) and weekly.
 *   npm run report                      # yesterday (UTC)
 *   npm run report -- --date 2026-12-10 # a given day
 *   npm run report -- --days 7          # the 7 days up to and including yesterday (or --date)
 *   npm run report -- --today           # today so far
 *   npm run report -- --full            # print the whole report, with the declined questions
 *   npm run report -- --no-webhook      # don't post the summary even if REPORT_WEBHOOK_URL is set
 *
 * Writes logs/reports/<period>.md (full, with declined questions) and .json, prints the summary,
 * and posts the summary (counts and alerts, no question text) to REPORT_WEBHOOK_URL if set.
 * Exit code 1 when there is a critical or warning alert, so a scheduler can flag the run.
 */
import { loadConfig } from "../src/config";
import { readAuditRecords } from "../src/observability/audit";
import { buildReport, formatReport, formatSummary } from "../src/observability/report";
import type { TraceRecord } from "../src/observability/trace";
import type { FileRef } from "../src/storage/folder";
import { storageOrExit } from "./storage";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const config = loadConfig();

const DAY = 86_400_000;
const startOfUtcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
const days = Number(opt("--days") ?? 1);
let to: number;
if (args.includes("--today")) to = Date.now();
else if (opt("--date")) {
  const d = Date.parse(`${opt("--date")}T00:00:00Z`);
  if (Number.isNaN(d)) {
    console.error("--date must be YYYY-MM-DD");
    process.exit(2);
  }
  to = d + DAY;
} else to = startOfUtcDay(new Date());
const from = args.includes("--today") ? startOfUtcDay(new Date()) : to - days * DAY;
const period = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };

const storage = await storageOrExit(config);

async function readJsonl<T>({ folder, name }: FileRef): Promise<T[]> {
  if (!(await folder.has(name))) return [];
  const out: T[] = [];
  for (const line of await folder.readLines(name)) {
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // A line cut off by a crash shouldn't stop the report.
    }
  }
  return out;
}

const traces = await readJsonl<TraceRecord>(storage.traces);
const audit = await readAuditRecords(storage.folder("audit"), { since: period.from.slice(0, 10), until: new Date(to - 1).toISOString().slice(0, 10) });

const report = buildReport(traces, audit, period, config.report.thresholds);
const name = days > 1 ? `${period.from.slice(0, 10)}_${new Date(to - 1).toISOString().slice(0, 10)}` : period.from.slice(0, 10);
const reports = storage.folder("reports");
const full = formatReport(report);
await reports.write(`${name}.md`, full);
await reports.write(`${name}.json`, `${JSON.stringify(report, null, 2)}\n`);

const summary = formatSummary(report);
console.log(summary);
console.log(args.includes("--full") ? `\n${full}` : storage.encrypted ? "\nThe full report is stored encrypted. To read it: npm run report -- --full" : `\nFull report: ${await reports.pathOf(`${name}.md`)}`);

if (config.report.webhookUrl && !args.includes("--no-webhook")) {
  try {
    const res = await fetch(config.report.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // "text" is what Slack, Teams (incoming webhook) and Mattermost display. No question text in it.
      body: JSON.stringify({ text: summary }),
      signal: AbortSignal.timeout(15_000),
    });
    console.log(res.ok ? "Summary posted to the webhook." : `Webhook answered HTTP ${res.status}.`);
    if (!res.ok) process.exitCode = 1;
  } catch (err) {
    console.error(`Webhook failed: ${String(err)}`);
    process.exitCode = 1;
  }
}

if (report.alerts.some((a) => a.level !== "notice")) process.exitCode = 1;
