/**
 * Extracted records kept on the server, with a person's changes to them.
 *
 * One JSON file per record, replaced in one step. A record belongs to the key label that read it: nobody else can
 * list, open, change or delete it. It keeps the result as the extraction gave it (`original`) and the changes, so
 * undoing one is leaving it out; `result` is the two together. It holds document text, like the index beside it.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../errors";
import type { ExtractionResult } from "./extract";
import type { CustomRecord } from "./fields";
import { applyReview, type FieldChange, type ReviewRequest } from "./review";

export type SavedChange = FieldChange & { at: string };

export interface SavedRecord {
  id: string;
  owner: string;
  /** The file's name as it was sent, or the path of a document in the app. */
  file: string;
  /** Set if it was read from a document in the app: deleting that for good takes the record with it. */
  source?: string;
  kind: string;
  model: string;
  savedAt: string;
  /** When a person last changed a value. */
  changedAt?: string;
  original: ExtractionResult<unknown>;
  changes: SavedChange[];
  result: ExtractionResult<unknown>;
}

/** What its owner sees; `original` and the owner's own label stay on the server. */
export type RecordView = Pick<SavedRecord, "id" | "file" | "kind" | "savedAt" | "changedAt" | "result">;

export interface RecordSummary extends Omit<RecordView, "result"> {
  status: ExtractionResult<unknown>["status"];
  /** Values still to compare with their quote, and values a person confirmed or corrected. */
  compare: number;
  person: number;
}

/** One value before and after a change, for the audit log. */
export interface ValueChange {
  record: SavedRecord;
  field: string;
  from: unknown;
  to: unknown;
}

export const recordView = ({ id, file, kind, savedAt, changedAt, result }: SavedRecord): RecordView => ({ id, file, kind, savedAt, ...(changedAt ? { changedAt } : {}), result });

export function recordSummary(record: SavedRecord): RecordSummary {
  const { result, ...rest } = recordView(record);
  const fields = result.status === "error" ? [] : (result.fields ?? []);
  return { ...rest, status: result.status, compare: fields.filter((f) => f.compare).length, person: fields.filter((f) => f.person).length };
}

const valueOf = (r: SavedRecord, field: string) => (r.result.status === "error" ? null : ((r.result.data as CustomRecord)[field]?.value ?? null));

export class RecordStore {
  private loading: Promise<Map<string, SavedRecord>> | undefined;
  private working: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {}

  private path(id: string) {
    return join(this.dir, `${id}.json`);
  }

  private load(): Promise<Map<string, SavedRecord>> {
    return (this.loading ??= (async () => {
      const names = await readdir(this.dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return [] as string[];
        throw new AppError("CONFIG", `The saved records can't be read (${this.dir}).`, { cause: err });
      });
      const records = new Map<string, SavedRecord>();
      for (const name of names.filter((n) => /^[0-9a-f-]{36}\.json$/.test(n))) {
        try {
          const r = JSON.parse(await readFile(join(this.dir, name), "utf8")) as SavedRecord;
          if (`${r.id}.json` !== name || !r.owner || !r.result || !r.original) throw new Error("not a saved record");
          records.set(r.id, r);
        } catch (err) {
          // One damaged file must not take the others with it. It stays where it is, for whoever runs the server.
          console.error(JSON.stringify({ level: "error", msg: "saved record skipped: its file can't be read", file: join(this.dir, name), error: String(err) }));
        }
      }
      return records;
    })().catch((err) => {
      this.loading = undefined;
      throw err;
    }));
  }

  /** One change at a time, in order, so two quick corrections of a record don't lose each other. */
  private queue<T>(work: (records: Map<string, SavedRecord>) => Promise<T>): Promise<T> {
    const run = this.working.then(async () => work(await this.load()));
    this.working = run.catch(() => undefined);
    return run;
  }

  /** The file first: what is in memory is never more than what is on disk. */
  private async write(records: Map<string, SavedRecord>, record: SavedRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(`${this.path(record.id)}.tmp`, JSON.stringify(record), { mode: 0o600 });
    await rename(`${this.path(record.id)}.tmp`, this.path(record.id));
    records.set(record.id, record);
  }

  private async drop(records: Map<string, SavedRecord>, record: SavedRecord): Promise<void> {
    await rm(this.path(record.id), { force: true });
    records.delete(record.id);
  }

  /** Someone else's record is reported like one that doesn't exist. */
  private own(records: Map<string, SavedRecord>, owner: string, id: string): SavedRecord {
    const record = records.get(id);
    if (!record || record.owner !== owner) throw new AppError("NOT_FOUND", "This record isn't saved any more. Reload the page and look again.");
    return record;
  }

  save(input: Pick<SavedRecord, "owner" | "file" | "source" | "kind" | "model"> & { result: ExtractionResult<unknown> }): Promise<SavedRecord> {
    return this.queue(async (records) => {
      const { result, ...rest } = input;
      const record: SavedRecord = { id: randomUUID(), ...rest, savedAt: new Date().toISOString(), original: result, changes: [], result };
      await this.write(records, record);
      return record;
    });
  }

  /** Newest first. */
  async list(owner: string): Promise<SavedRecord[]> {
    return [...(await this.load()).values()].filter((r) => r.owner === owner).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  async get(owner: string, id: string): Promise<SavedRecord> {
    return this.own(await this.load(), owner, id);
  }

  /** Puts a change in place of any earlier one for that field; `undefined` takes the earlier one back. */
  change(owner: string, id: string, field: string, change: FieldChange | undefined): Promise<ValueChange> {
    return this.queue(async (records) => {
      const before = this.own(records, owner, id);
      const others = before.changes.filter((c) => c.field !== field);
      if (!change && others.length === before.changes.length) throw new AppError("NOT_FOUND", "There is no change to undo here. Reload the page and look again.");
      const at = new Date().toISOString();
      const changes = change ? [...others, { ...change, at }] : others;
      const request = { items: [{ file: before.file, result: before.original }], changes: changes.map(({ at: _, ...c }) => ({ item: 0, ...c })) };
      const record: SavedRecord = { ...before, changes, changedAt: at, result: applyReview(request as unknown as ReviewRequest)[0]!.result };
      await this.write(records, record);
      return { record, field, from: valueOf(before, field), to: valueOf(record, field) };
    });
  }

  remove(owner: string, id: string): Promise<SavedRecord> {
    return this.queue(async (records) => {
      const record = this.own(records, owner, id);
      await this.drop(records, record);
      return record;
    });
  }

  /** Everybody's records read from a document in the app, when that is deleted for good. */
  removeSource(source: string): Promise<SavedRecord[]> {
    return this.removeAll((r) => r.source === source);
  }

  /** Records read more than `days` ago; 0 keeps everything. */
  async prune(days: number, now = Date.now()): Promise<SavedRecord[]> {
    return days > 0 ? this.removeAll((r) => now - Date.parse(r.savedAt) > days * 86_400_000) : [];
  }

  private removeAll(which: (r: SavedRecord) => boolean): Promise<SavedRecord[]> {
    return this.queue(async (records) => {
      const gone = [...records.values()].filter(which);
      for (const r of gone) await this.drop(records, r);
      return gone;
    });
  }
}
