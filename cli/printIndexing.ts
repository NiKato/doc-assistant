import type { IndexingResult } from "../src/service";

/** Human summary of an ingest or sync. The full report is in the saved JSON file. */
export function printIndexingResult(r: IndexingResult, embedderId: string): void {
  const head =
    r.mode === "full"
      ? `Full rebuild (${r.fullReason ?? "requested"})`
      : `Synced: ${r.added.length} added, ${r.updated.length} updated, ${r.removed.length} removed, ${r.unchanged} unchanged`;
  console.log(
    `${head}\nIndex: ${r.documents} documents → ${r.chunks} chunks with ${embedderId}` +
      (r.embeddingTokens ? ` (${r.embeddingTokens} embedding tokens)` : "") +
      `\n  ${r.indexPath}\nReport: ${r.reportPath}`,
  );
  const list = (label: string, items: string[]) => items.length && console.log(`${label}:\n${items.map((s) => `  ${s}`).join("\n")}`);
  if (r.mode === "incremental") {
    list("Added", r.added);
    list("Updated", r.updated);
    list("Removed", r.removed);
  }
  for (const f of r.failures)
    console.warn(`FAILED ${f.source}: ${f.error}${f.wasIndexed ? " (its previous version is no longer searchable)" : ""}`);
  for (const q of r.quarantined) console.warn(`Quarantined paragraph in ${q.source} (${q.pattern}): "${q.excerpt}…"`);
  for (const d of r.duplicates)
    console.warn(`Possible duplicate (${d.reason}), all searchable: ${d.sources.join(", ")}. Keep only the current version.`);
}
