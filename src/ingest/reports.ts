/** One JSON report per ingest or sync: what was added, changed, removed, left out, and which paragraphs were filtered. */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writePrivate } from "../privateFiles";

const REPORT = /^\d{4}-.*-(ingest|sync)\.json$/;

export const listReports = async (dir: string): Promise<string[]> =>
  (await readdir(dir).catch(() => [] as string[])).filter((n) => REPORT.test(n)).map((n) => join(dir, n));

export async function saveReport(dir: string, operation: "ingest" | "sync", createdAt: string, body: object): Promise<string> {
  const path = join(dir, `${createdAt.replace(/[:.]/g, "-")}-${operation}.json`);
  await writePrivate(path, JSON.stringify(body, null, 2));
  return path;
}

/** Reports quote the start of each filtered paragraph. When its document is deleted for good, the quote goes too. */
export async function forgetExcerpts(dir: string, sources: string[]): Promise<void> {
  for (const path of await listReports(dir)) {
    const text = await readFile(path, "utf8");
    let report: { quarantined?: { source: string; excerpt: string }[] };
    try {
      report = JSON.parse(text);
    } catch {
      continue; // cut off by a crash: not a report any more
    }
    const quotes = report.quarantined?.filter((q) => sources.includes(q.source) && q.excerpt) ?? [];
    if (!quotes.length) continue;
    for (const q of quotes) q.excerpt = "";
    await writePrivate(path, JSON.stringify(report, null, 2));
  }
}
