/**
 * The obligations register: who must do what, by when, according to which document, kept between visits.
 *
 * One entry per document, read with the `policy` extraction. The extraction judges a record as a whole; the
 * register judges each line on its own, so one bad quote doesn't hide nine good lines, and a line without a
 * quote from the document never gets in. An entry remembers the hash of the file it was read from: when the
 * file changes, its lines are reported as "changed" until the document is read again.
 *
 * The model misses duties. `uncovered` lists the sentences that sound like one but that no line quotes, and
 * `sectionsWithout` the other parts nothing came from, so a person knows where to look. Neither is complete.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtractionResult } from "../extraction/extract";
import { csvTable } from "../extraction/export";
import type { PolicyRecord } from "../extraction/schemas";
import { canonicalForMatch } from "../ingest/normalize";
import { findUnsupportedClaims } from "../qa/claims";
import { kindOf, uncoveredDuties, type LineKind, type UncoveredSentence } from "./duties";
import type { NormalizedDocument } from "../types";

export interface ObligationLine {
  requirement: string;
  /** "permission": the quote allows or gives something and binds nobody. Judged by its wording. */
  kind: LineKind;
  deadline: string | null;
  /** Verbatim in the document: checked. */
  quote: string;
  /** Page or heading the quote is under; null when the document has none there. */
  section: string | null;
  /** Things the line says that its quote doesn't. */
  flags: { reason: "deadline" | "number" | "negation"; detail: string }[];
}

export interface RegisterEntry {
  source: string;
  title: string;
  /** Hash of the file the lines were read from. */
  sha256: string;
  readAt: string;
  model: string;
  traceId: string;
  /** Owning team, only if the name appears in the document. */
  owner: string | null;
  lines: ObligationLine[];
  /** Lines left out because their quote isn't in the document. Kept for review, never part of the register. */
  rejected: { requirement: string; quote: string }[];
  /** Sentences that sound like a duty but have no line. */
  uncovered: UncoveredSentence[];
  /** Sections with neither a line nor an uncovered sentence. */
  sectionsWithout: string[];
  /** Set when the document could not be read; there are no lines then. */
  error: { code: string; message: string } | null;
}

/** unread: never read · current: the file is the one that was read · changed: it has changed since */
export type RegisterState = "unread" | "current" | "changed";

export interface RegisterDocument extends Partial<RegisterEntry> {
  source: string;
  title: string;
  state: RegisterState;
  /** Tables of data (CSV, JSON) hold no obligations as a rule: read only when asked for by name. */
  byDefault: boolean;
}

const words = (s: string) => canonicalForMatch(s).split(" ").filter(Boolean).length;

export function buildEntry(
  doc: NormalizedDocument,
  result: ExtractionResult<PolicyRecord>,
  meta: { sha256: string; model: string; readAt?: string },
): RegisterEntry {
  const base = {
    source: doc.source,
    title: doc.title,
    sha256: meta.sha256,
    readAt: meta.readAt ?? new Date().toISOString(),
    model: meta.model,
    traceId: result.traceId,
  };
  if (result.status === "error") {
    return { ...base, owner: null, lines: [], rejected: [], uncovered: [], sectionsWithout: [], error: { code: result.code, message: result.message } };
  }

  const sections = doc.sections.map((s) => ({ heading: s.heading, text: canonicalForMatch(s.text) }));
  const whole = canonicalForMatch([doc.title, ...doc.sections.flatMap((s) => [s.heading ?? "", s.text])].join("\n"));
  const lines: ObligationLine[] = [];
  const rejected: RegisterEntry["rejected"] = [];
  const seen = new Set<string>();
  const used = new Set<string | null>();
  for (const o of result.data.obligations) {
    const quote = canonicalForMatch(o.evidence);
    const id = JSON.stringify([canonicalForMatch(o.requirement), quote]);
    if (seen.has(id)) continue;
    seen.add(id);
    const home = sections.find((s) => s.text.includes(quote));
    // A single word matches almost anything, as in answers (src/qa/verify.ts).
    if (words(o.evidence) < 2 || (!home && !whole.includes(quote))) {
      rejected.push({ requirement: o.requirement, quote: o.evidence });
      continue;
    }
    if (home) used.add(home.heading);
    const deadline = o.deadline?.trim() || null;
    const flags: ObligationLine["flags"] = findUnsupportedClaims(o.requirement, [{ quote: o.evidence }]).map(({ reason, detail }) => ({ reason, detail }));
    if (deadline && !quote.includes(canonicalForMatch(deadline))) flags.push({ reason: "deadline", detail: deadline });
    lines.push({ requirement: o.requirement, kind: kindOf(o.evidence), deadline, quote: o.evidence, section: home?.heading ?? null, flags });
  }

  const uncovered = uncoveredDuties(doc, lines.map((l) => l.quote));
  for (const u of uncovered) used.add(u.section);
  const owner = result.data.owner_team?.trim() || null;
  return {
    ...base,
    owner: owner && whole.includes(canonicalForMatch(owner)) ? owner : null,
    lines,
    rejected,
    uncovered,
    sectionsWithout: [...new Set(sections.filter((s) => s.text && !used.has(s.heading)).map((s) => s.heading ?? "Opening text"))],
    error: null,
  };
}

/** The register on disk: one JSON file, replaced in one step. It holds document text, like the index beside it. */
export class ObligationRegister {
  private entries: Map<string, RegisterEntry> | undefined;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  private async load(): Promise<Map<string, RegisterEntry>> {
    if (!this.entries) {
      let list: RegisterEntry[] = [];
      try {
        list = (JSON.parse(await readFile(this.path, "utf8")) as { entries: RegisterEntry[] }).entries;
      } catch (err) {
        // No file yet is normal. A damaged one must not be silently replaced by an empty register.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      this.entries ??= new Map(list.map((e) => [e.source, e]));
    }
    return this.entries;
  }

  async get(source: string): Promise<RegisterEntry | undefined> {
    return (await this.load()).get(source);
  }

  async put(entry: RegisterEntry): Promise<void> {
    (await this.load()).set(entry.source, entry);
    await this.save();
  }

  /** Forget a document's lines, e.g. when its file is deleted for good. */
  async remove(source: string): Promise<void> {
    if ((await this.load()).delete(source)) await this.save();
  }

  private save(): Promise<void> {
    const run = this.writing.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      await writeFile(tmp, JSON.stringify({ version: 1, entries: [...this.entries!.values()] }, null, 1), { mode: 0o600 });
      await rename(tmp, this.path);
    });
    this.writing = run.catch(() => undefined);
    return run;
  }

  /** Every searchable document with its lines, if read. Archived documents are left out but not forgotten. */
  async view(files: { source: string; title: string; sha256: string }[]): Promise<RegisterDocument[]> {
    const entries = await this.load();
    return files.map((f) => {
      const e = entries.get(f.source);
      const byDefault = !/\.(csv|json)$/i.test(f.source);
      if (!e) return { source: f.source, title: f.title, state: "unread", byDefault };
      return { ...e, title: f.title, state: e.sha256 === f.sha256 ? "current" : "changed", byDefault };
    });
  }
}

/** Worth reading in a "read all": new, changed, or failed last time. */
export const needsReading = (d: RegisterDocument) => d.byDefault && (d.state !== "current" || !!d.error);

const FLAG_TEXT = { deadline: "deadline not in the quote", number: "number not in the quote", negation: "“not” claim the quote doesn't make" };

export function registerToCsv(documents: RegisterDocument[]): string {
  return csvTable(
    ["document", "file", "section", "owner", "kind", "obligation", "deadline", "quote", "to check", "document changed since", "read at"],
    documents.flatMap((d) => [
      ...(d.lines ?? []).map((l) => [
        d.title,
        d.source,
        l.section,
        d.owner ?? null,
        l.kind === "duty" ? "obligation" : "permission or benefit",
        l.requirement,
        l.deadline,
        l.quote,
        l.flags.map((f) => `${FLAG_TEXT[f.reason]}: ${f.detail}`).join("; "),
        d.state === "changed" ? "yes" : "no",
        d.readAt ?? null,
      ]),
      // Without these rows a spreadsheet would look complete when it isn't.
      ...(d.uncovered ?? []).map((u) => [
        d.title, d.source, u.section, d.owner ?? null, "no line yet", null, null, u.sentence,
        "sounds like a duty, but the AI made no line for it", d.state === "changed" ? "yes" : "no", d.readAt ?? null,
      ]),
    ]),
  );
}
