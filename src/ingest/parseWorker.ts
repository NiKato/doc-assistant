/** Runs in a worker thread (src/ingest/isolated.ts): opens one PDF or Word file at a time. */
import { parentPort } from "node:worker_threads";
import { toAppError } from "../errors";
import { parseBinaryDocument } from "./loaders";

export interface ParseJob {
  bytes: Uint8Array;
  source: string;
  type: "pdf" | "docx";
}

parentPort!.on("message", (job: ParseJob) => {
  parseBinaryDocument(Buffer.from(job.bytes), job.source, job.type).then(
    (doc) => parentPort!.postMessage({ doc }),
    (err) => {
      const { code, message } = toAppError(err);
      parentPort!.postMessage({ error: { code: err?.name === "AppError" ? code : "INGEST", message } });
    },
  );
});
