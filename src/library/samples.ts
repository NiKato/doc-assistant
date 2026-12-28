/**
 * The fictional sample documents (Halden Robotics), for trying the app before there are any of your own.
 * They go into `samples/` in the documents folder, so they are easy to recognise and to take out again.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PolicyRecord } from "../extraction/schemas";
import { sourceTypeFor } from "../ingest/loaders";
import type { Folder } from "../storage/folder";

/** Listed by name: other files in the same folder may be somebody's own. */
export const SAMPLE_FILES = [
  "handbook/onboarding.docx",
  "handbook/remote-work.md",
  "handbook/time-off.md",
  "notes/vendor-faq.txt",
  "policies/equipment-policy.pdf",
  "policies/security-incident.md",
  "policies/travel-expense.md",
  "reference/benefits.json",
  "reference/offices.csv",
];
const FOLDER = "samples";

/** A real reading of the samples by a local model, recorded so that nobody has to wait for one to see the register. */
export interface RecordedReading {
  model: string;
  documents: { file: string; sha256: string; readAt: string; owner_team: string | null; applies_to: string[]; obligations: PolicyRecord["obligations"] }[];
}

export interface SamplesState {
  /** available: can be loaded; loaded: in the documents folder; builtin: the app runs on the sample folder itself. */
  state: "available" | "loaded" | "builtin";
  count: number;
}

export class SampleDocuments {
  /** @param dir where the samples are shipped; an install without them (the Docker image) offers none */
  constructor(
    private readonly dir: string,
    private readonly documents: Folder,
  ) {}

  /** Null if this install has no samples, or if there are other documents they would be mixed with. */
  async state(): Promise<SamplesState | null> {
    if (!existsSync(join(this.dir, SAMPLE_FILES[0]!))) return null;
    if (resolve(this.dir) === resolve(this.documents.dir)) return { state: "builtin", count: SAMPLE_FILES.length };
    const loaded = await this.loaded();
    if (loaded.length) return { state: "loaded", count: loaded.length };
    return (await this.hasDocuments()) ? null : { state: "available", count: SAMPLE_FILES.length };
  }

  /** The samples in the documents folder. A copy somebody has changed is their document now, and not listed. */
  async loaded(): Promise<string[]> {
    const same = await Promise.all(
      SAMPLE_FILES.map(async (f) => {
        try {
          const [shipped, copy] = await Promise.all([readFile(join(this.dir, f)), this.documents.read(`${FOLDER}/${f}`)]);
          return shipped.equals(copy);
        } catch {
          return false;
        }
      }),
    );
    return SAMPLE_FILES.filter((_, i) => same[i]).map((f) => `${FOLDER}/${f}`);
  }

  files(): Promise<{ source: string; bytes: Buffer }[]> {
    return Promise.all(SAMPLE_FILES.map(async (f) => ({ source: `${FOLDER}/${f}`, bytes: await readFile(join(this.dir, f)) })));
  }

  /** The recorded reading, by the name each document has once loaded. */
  async reading(): Promise<{ model: string; documents: (RecordedReading["documents"][number] & { source: string })[] }> {
    const r = JSON.parse(await readFile(join(this.dir, "../samples-reading.json"), "utf8")) as RecordedReading;
    return { model: r.model, documents: r.documents.map((d) => ({ ...d, source: `${FOLDER}/${d.file}` })) };
  }

  private async hasDocuments(): Promise<boolean> {
    const all = await this.documents.list({ deep: true });
    return all.some((f) => sourceTypeFor(f) !== undefined && !f.split("/").some((part) => part.startsWith(".")));
  }
}
