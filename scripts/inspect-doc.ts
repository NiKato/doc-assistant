/** Debug helper: show how a file is parsed into sections. Usage: npx tsx scripts/inspect-doc.ts <file>... */
import { relative } from "node:path";
import { loadDocument } from "../src/ingest/loaders";

for (const file of process.argv.slice(2)) {
  const doc = await loadDocument(file, relative("data/docs", file));
  console.log(`== ${doc.source} | ${doc.type} | "${doc.title}"`);
  for (const s of doc.sections) console.log(`  [${s.heading ?? "—"}] ${JSON.stringify(s.text)}`);
}
