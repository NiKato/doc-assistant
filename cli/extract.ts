import { loadConfig } from "../src/config";
import { type ExtractionKind, extractionSpecs } from "../src/extraction/schemas";
import { createService } from "../src/service";

const [kindArg, path] = process.argv.slice(2);
const kinds = Object.keys(extractionSpecs);
if (!kindArg || !path || !kinds.includes(kindArg)) {
  console.error(`Usage: npm run extract -- <${kinds.join("|")}> <file>`);
  process.exit(2);
}
const result = await createService(loadConfig()).extractFile(kindArg as ExtractionKind, path);
console.log(JSON.stringify(result, null, 2));
if (result.status !== "ok") process.exitCode = 1;
