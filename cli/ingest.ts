/** Full rebuild: every document parsed and embedded again. For day-to-day updates use `npm run sync`. */
import { loadConfig } from "../src/config";
import { createService } from "../src/service";
import { printIndexingResult } from "./printIndexing";

const dir = process.argv[2];
const service = createService(loadConfig());
const result = await service.ingest(dir);
printIndexingResult(result, service.embedder.id);
if (result.failures.length) process.exitCode = 1;
