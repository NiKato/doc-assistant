/** Reads documents into the obligations register in the background, one at a time, one run at a time. */
import type { Reader } from "../src/library/book";
import type { KnowledgeService } from "../src/service";
import { AppError, toAppError } from "../src/errors";
import { needsReading } from "../src/register/register";

export interface RegisterRunState {
  status: "running" | "stopping" | "finished" | "stopped";
  startedAt: string;
  finishedAt: string | null;
  total: number;
  done: number;
  /** The document being read, or waiting for the model. */
  current: string | null;
  failures: { source: string; message: string }[];
}

export class RegisterRun {
  private run: RegisterRunState | null = null;

  constructor(
    private readonly service: Pick<KnowledgeService, "obligations" | "readObligations">,
    /** Waits for a free model slot, within the organisation's limit, so questions get their turn between documents. */
    private readonly slot: <T>(fn: () => Promise<T>) => Promise<T>,
    private readonly retryMs = 5_000,
  ) {}

  get state(): RegisterRunState | null {
    return this.run;
  }

  get active(): boolean {
    return this.run?.status === "running" || this.run?.status === "stopping";
  }

  /** `sources`: these documents; without it, every one that is new, changed or failed last time. */
  async start(sources: string[] | undefined, who: Reader): Promise<RegisterRunState> {
    const documents = await this.service.obligations(who);
    if (this.active) throw new AppError("CONFLICT", "Documents are already being read. Wait for that to finish, or stop it.");
    const unknown = sources?.find((s) => !documents.some((d) => d.source === s));
    if (unknown !== undefined) throw new AppError("NOT_FOUND", `No document ${unknown}.`);
    const list = sources ? [...new Set(sources)] : documents.filter(needsReading).map((d) => d.source);
    if (!list.length) throw new AppError("CONFLICT", "Every document has been read and none has changed since.");
    const run: RegisterRunState = { status: "running", startedAt: new Date().toISOString(), finishedAt: null, total: list.length, done: 0, current: list[0]!, failures: [] };
    this.run = run;
    void this.work(run, list, who);
    return run;
  }

  /** Stops after the document being read now: the model can't be interrupted halfway. */
  stop(): RegisterRunState | null {
    if (this.run?.status === "running") this.run.status = "stopping";
    return this.run;
  }

  private async work(run: RegisterRunState, list: string[], who: Reader) {
    for (let i = 0; i < list.length && run.status === "running"; ) {
      const source = list[i]!;
      run.current = source;
      try {
        const entry = await this.slot(async () => (run.status === "running" ? this.service.readObligations(source, who) : null));
        if (!entry) break;
        if (entry.error) run.failures.push({ source, message: entry.error.message });
        if (entry.error?.code === "LIMIT_REACHED") run.status = "stopping";
      } catch (err) {
        if ((err as { code?: string }).code === "BUSY") {
          await new Promise((r) => setTimeout(r, this.retryMs)); // the queue is full of questions: they go first
          continue;
        }
        run.failures.push({ source, message: toAppError(err).message });
        if ((err as { code?: string }).code === "LIMIT_REACHED") {
          run.status = "stopping"; // the rest would only fail the same way
          break;
        }
      }
      run.done += 1;
      i += 1;
    }
    run.status = run.status === "running" ? "finished" : "stopped";
    run.current = null;
    run.finishedAt = new Date().toISOString();
  }
}
