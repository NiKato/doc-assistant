/**
 * Bring the index in line with the documents folder:
 *   npm run sync            # new/changed files processed, unchanged reused, deleted dropped
 *   npm run sync -- <dir>   # another folder (default DOCS_DIR)
 * Exit code 1 if any file failed, so a scheduled job can alert on it.
 */
import { createService } from "../src/service";
import { printIndexingResult } from "./printIndexing";
import { singleConfig } from "./single";

const dir = process.argv[2];
const service = createService(singleConfig());
const result = await service.sync(dir);
printIndexingResult(result, service.embedder.id);
if (result.failures.length) process.exitCode = 1;
