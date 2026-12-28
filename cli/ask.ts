import { loadConfig } from "../src/config";
import { createService } from "../src/service";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const question = args.filter((a) => a !== "--json").join(" ");
if (!question) {
  console.error('Usage: npm run ask -- "your question" [--json]');
  process.exit(2);
}

const result = await createService(loadConfig()).ask(question);
if (asJson) {
  console.log(JSON.stringify(result, null, 2));
} else {
  switch (result.status) {
    case "answered":
      console.log(`\n${result.answer}\n\nSources:`);
      result.citations.forEach((c, i) =>
        console.log(`  [${i + 1}] ${c.source}${c.section ? ` › ${c.section}` : ""}\n      "${c.quote}"`),
      );
      if (result.citationIssues.length) console.log(`  (${result.citationIssues.length} citation(s) failed verification and were dropped)`);
      for (const u of result.unsupportedClaims) console.log(`  ⚑ Not in the quotes (${u.reason} "${u.detail}"): ${u.sentence}`);
      for (const n of result.nearby ?? []) console.log(`  ○ Not in the answer, but beside a quote (${n.figure}): ${n.sentence}`);
      break;
    case "insufficient_context":
      console.log(`\nI can't answer that from the documents (${result.decidedBy}).\n${result.reason}`);
      break;
    case "needs_clarification":
      console.log(`\nClarification needed: ${result.clarifyingQuestion}`);
      break;
    case "error":
      console.error(`\nError [${result.code}]: ${result.message}`);
      process.exitCode = 1;
  }
  console.log(`\ntrace ${result.traceId}  top hits: ${result.retrieved.slice(0, 3).map((r) => `${r.chunkId} (${r.score})`).join(", ")}`);
}
