/** Full rebuild: every document parsed and embedded again. For day-to-day updates use `npm run sync`. */
import { createService } from "../src/service";
import { printIndexingResult } from "./printIndexing";
import { singleConfig } from "./single";

const dir = process.argv[2];
const service = createService(singleConfig());
const result = await service.ingest(dir);
printIndexingResult(result, service.embedder.id);
if (result.failures.length) process.exitCode = 1;
