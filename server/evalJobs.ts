/**
 * Run the eval suite from the API: the same runner as `npm run eval` / `kb eval`, started as a child
 * process, so results are identical to the command line and land in the same results folders.
 *
 * One run at a time: a full run keeps the model busy for minutes and slows answers for everyone, which the
 * page says before starting one. Datasets are discovered, never taken as a path from the request.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export interface EvalJobsConfig {
  /** Folder holding dataset.jsonl and/or clients/<name>/dataset.jsonl. */
  evalsDir: string;
  /** Where eval runs build their own index (never the live INDEX_PATH). */
  indexDir: string;
}

export interface Dataset {
  id: string;
  path: string;
  cases: number;
  resultsDir: string;
}

export interface EvalJob {
  id: string;
  dataset: string;
  mode: "retrieval-only" | "full";
  status: "running" | "passed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  /** Last lines of the runner's output: per-case PASS/FAIL lines and the summary. */
  output: string[];
  /** The results file's summary and baseline comparison, once written. */
  summary: Record<string, unknown> | null;
  comparison: Record<string, unknown> | null;
  resultFile: string | null;
}

export type Spawner = (args: string[]) => { onLine: (cb: (line: string) => void) => void; done: Promise<number> };

const MAX_LINES = 300;

/** The runner: dist/eval.mjs in the built image, evals/run.ts through tsx in development. */
export const defaultSpawner: Spawner = (args) => {
  const built = join(import.meta.dirname, "eval.mjs");
  const argv = existsSync(built) ? [built, ...args] : ["--import", "tsx", "evals/run.ts", ...args];
  const child = spawn(process.execPath, argv, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  const listeners: ((l: string) => void)[] = [];
  const feed = (buf: Buffer) => {
    for (const line of buf.toString("utf8").split("\n")) if (line.trim()) listeners.forEach((cb) => cb(line));
  };
  child.stdout.on("data", feed);
  child.stderr.on("data", feed);
  return {
    onLine: (cb) => listeners.push(cb),
    done: new Promise((res) => {
      child.on("close", (code) => res(code ?? 1));
      child.on("error", () => res(1));
    }),
  };
};

export class EvalJobs {
  private readonly jobs: EvalJob[] = [];

  constructor(
    private readonly cfg: EvalJobsConfig,
    private readonly spawner: Spawner = defaultSpawner,
  ) {}

  async datasets(): Promise<Dataset[]> {
    const found: string[] = [];
    const root = join(this.cfg.evalsDir, "dataset.jsonl");
    if (existsSync(root)) found.push(root);
    try {
      for (const e of await readdir(join(this.cfg.evalsDir, "clients"), { withFileTypes: true })) {
        const p = join(this.cfg.evalsDir, "clients", e.name, "dataset.jsonl");
        if (e.isDirectory() && existsSync(p)) found.push(p);
      }
    } catch {
      // no clients folder
    }
    return Promise.all(
      found.map(async (p) => ({
        id: relative(this.cfg.evalsDir, p).split("\\").join("/"),
        path: p,
        cases: (await readFile(p, "utf8")).split("\n").filter((l) => l.trim()).length,
        resultsDir: this.resultsDirFor(p),
      })),
    );
  }

  /** Mirrors evals/run.ts: the built-in evals/dataset.jsonl writes to evals/results, others to <dataset folder>/results. */
  private resultsDirFor(path: string) {
    return resolve(path) === resolve("evals/dataset.jsonl") ? "evals/results" : join(dirname(path), "results");
  }

  list(): EvalJob[] {
    return [...this.jobs].reverse();
  }

  get(id: string): EvalJob | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  /** Past runs of a dataset from its results folder, newest first. */
  async history(datasetId: string, limit = 10) {
    const ds = (await this.datasets()).find((d) => d.id === datasetId);
    if (!ds) return [];
    let names: string[];
    try {
      names = (await readdir(ds.resultsDir)).filter((n) => /^\d{4}-.*-(full|retrieval-only)\.json$/.test(n)).sort().reverse().slice(0, limit);
    } catch {
      return [];
    }
    const out = [];
    for (const n of names) {
      try {
        const f = JSON.parse(await readFile(join(ds.resultsDir, n), "utf8")) as { summary?: Record<string, unknown>; comparison?: Record<string, unknown> };
        out.push({ file: n, summary: pickSummary(f.summary), regressions: Array.isArray(f.comparison?.["broken"]) ? (f.comparison["broken"] as unknown[]).length : null });
      } catch {
        // half-written or hand-edited file: skip
      }
    }
    return out;
  }

  async start(datasetId: string, mode: EvalJob["mode"]): Promise<EvalJob> {
    if (this.jobs.some((j) => j.status === "running")) throw Object.assign(new Error("An eval run is already in progress."), { code: "BUSY" });
    const ds = (await this.datasets()).find((d) => d.id === datasetId);
    if (!ds) throw Object.assign(new Error(`Unknown dataset ${datasetId}`), { code: "NOT_FOUND" });
    const indexName = basename(dirname(ds.path)) || "dataset";
    const args = ["--dataset", ds.path, "--index", join(this.cfg.indexDir, `eval-${indexName}.json`), "--allow-regressions"];
    if (mode === "retrieval-only") args.push("--retrieval-only");

    const job: EvalJob = {
      id: randomUUID(),
      dataset: ds.id,
      mode,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      exitCode: null,
      output: [],
      summary: null,
      comparison: null,
      resultFile: null,
    };
    this.jobs.push(job);
    if (this.jobs.length > 20) this.jobs.splice(0, this.jobs.length - 20);

    const run = this.spawner(args);
    run.onLine((line) => {
      job.output.push(line);
      if (job.output.length > MAX_LINES) job.output.splice(0, job.output.length - MAX_LINES);
    });
    void run.done.then(async (code) => {
      job.exitCode = code;
      job.finishedAt = new Date().toISOString();
      try {
        const names = (await readdir(ds.resultsDir)).filter((n) => n.endsWith(`-${mode}.json`) && /^\d{4}-/.test(n)).sort();
        const newest = names.at(-1);
        // Only a file written during this run counts (names are ISO timestamps).
        if (newest && newest >= job.startedAt.replace(/[:.]/g, "-")) {
          const f = JSON.parse(await readFile(join(ds.resultsDir, newest), "utf8")) as { summary?: Record<string, unknown>; comparison?: Record<string, unknown> };
          job.resultFile = newest;
          job.summary = pickSummary(f.summary);
          job.comparison = f.comparison ?? null;
        }
      } catch {
        // no results folder: the run failed before writing (see output)
      }
      job.status = code === 0 && job.summary ? "passed" : "failed";
    });
    return job;
  }
}

/** The headline numbers, as the runner wrote them: nothing computed here. */
function pickSummary(s: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!s) return null;
  const keep = ["mode", "cases", "passRate", "abstentionRecall", "falseAbstentionRate", "citationValidity", "recallAtK", "mrr", "sectionRecallAtK", "latencyMs", "model", "embedder", "startedAt"];
  return Object.fromEntries(keep.filter((k) => k in s).map((k) => [k, s[k]]));
}
