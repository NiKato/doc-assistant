/**
 * PDF and Word files are opened in a worker thread with a time and a memory limit. A file made to be slow or huge
 * then fails on its own, and people asking questions meanwhile don't wait for it.
 *
 * One thread, one file at a time, kept for the next file: starting it takes longer than reading a normal document.
 * It is a limit on time and memory, not a sandbox: the thread has the same rights as the app.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { AppError, type ErrorCode } from "../errors";
import type { NormalizedDocument } from "../types";
import type { ParseJob } from "./parseWorker";

type Reply = { doc: NormalizedDocument } | { error: { code: ErrorCode; message: string } };

/** dist/parse-worker.mjs in the built image, the source through tsx in development. */
function startWorker(heapMb: number): Worker {
  const built = join(import.meta.dirname, "parse-worker.mjs");
  const [file, execArgv] = existsSync(built) ? [built, []] : [join(import.meta.dirname, "parseWorker.ts"), ["--import", "tsx"]];
  // An empty environment: reading a file needs no keys.
  return new Worker(file, { execArgv, env: {}, resourceLimits: { maxOldGenerationSizeMb: heapMb } });
}

class TooSlow extends Error {}

export class IsolatedParser {
  private worker: Worker | undefined;
  private working: Promise<unknown> = Promise.resolve();

  constructor(private readonly limits = { ms: 120_000, heapMb: 1024 }) {}

  parse(job: ParseJob): Promise<NormalizedDocument> {
    const run = this.working.then(() => this.run(job));
    this.working = run.catch(() => undefined);
    return run;
  }

  private thread(): Worker {
    if (!this.worker) {
      const worker = startWorker(this.limits.heapMb);
      const gone = () => {
        if (this.worker === worker) this.worker = undefined;
      };
      this.worker = worker.on("error", gone).on("exit", gone);
    }
    return this.worker;
  }

  private async run(job: ParseJob): Promise<NormalizedDocument> {
    const worker = this.thread();
    let reply: Reply;
    worker.ref(); // the process stays until this file is read, but an idle thread doesn't keep it alive
    try {
      reply = await this.ask(worker, job);
    } catch (err) {
      // Too slow or out of memory: this thread is no use any more; the next file gets a new one.
      this.worker = undefined;
      await worker.terminate();
      const why =
        err instanceof TooSlow
          ? "took too long to open and was given up"
          : (err as NodeJS.ErrnoException).code === "ERR_WORKER_OUT_OF_MEMORY"
            ? "needs too much memory to open"
            : "could not be opened";
      throw new AppError("INGEST", `${job.source} ${why}.`, { cause: err });
    } finally {
      worker.unref();
    }
    if ("error" in reply) throw new AppError(reply.error.code, reply.error.message);
    return reply.doc;
  }

  private ask(worker: Worker, job: ParseJob): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      const stopped = () => reject(new Error("The thread stopped."));
      const timer = setTimeout(() => settle(() => reject(new TooSlow())), this.limits.ms);
      const settle = (done: () => void) => {
        clearTimeout(timer);
        worker.off("message", onReply).off("error", onError).off("exit", stopped);
        done();
      };
      const onReply = (reply: Reply) => settle(() => resolve(reply));
      const onError = (err: Error) => settle(() => reject(err));
      worker.on("message", onReply).on("error", onError).on("exit", stopped);
      worker.postMessage(job);
    });
  }
}
