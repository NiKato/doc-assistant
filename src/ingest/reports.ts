/** One JSON report per ingest or sync: what was added, changed, removed, left out, and which paragraphs were filtered. */
import type { Folder } from "../storage/folder";

export const REPORT_FILE = /^\d{4}-.*-(ingest|sync)\.json$/;

/** Returns where the report is. */
export async function saveReport(folder: Folder, operation: "ingest" | "sync", createdAt: string, body: object): Promise<string> {
  const name = `${createdAt.replace(/[:.]/g, "-")}-${operation}.json`;
  await folder.write(name, JSON.stringify(body, null, 2));
  return folder.pathOf(name);
}

/** Reports quote the start of each filtered paragraph. When its document is deleted for good, the quote goes too. */
export async function forgetExcerpts(folder: Folder, sources: string[]): Promise<void> {
  for (const name of (await folder.list()).filter((n) => REPORT_FILE.test(n))) {
    const text = (await folder.read(name)).toString("utf8");
    let report: { quarantined?: { source: string; excerpt: string }[] };
    try {
      report = JSON.parse(text);
    } catch {
      continue; // cut off by a crash: not a report any more
    }
    const quotes = report.quarantined?.filter((q) => sources.includes(q.source) && q.excerpt) ?? [];
    if (!quotes.length) continue;
    for (const q of quotes) q.excerpt = "";
    await folder.write(name, JSON.stringify(report, null, 2));
  }
}
