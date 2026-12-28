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
import { join } from "node:path";
import type { ExtractionResult } from "../extraction/extract";
import { csvTable } from "../extraction/export";
import type { PolicyRecord } from "../extraction/schemas";
import { canonicalForMatch } from "../ingest/normalize";
import { findUnsupportedClaims } from "../qa/claims";
import { deadlineIn, whoAtStart } from "./details";
import { compareSentences, type SentenceChange } from "./changes";
import { kindOf, sentencesIn, uncoveredDuties, type DocumentSentence, type LineKind } from "./duties";
import { AppError } from "../errors";
import { asFile, type FileRef, type Folder, PlainFolder } from "../storage/folder";
import type { NormalizedDocument } from "../types";
import { applyDecisions, overlap, type Decision, type OpenSentence, type RemovedLine, type ReviewedLine } from "./review";

export interface ObligationLine {
  requirement: string;
  /** "permission": the quote allows or gives something and binds nobody. Judged by its wording. */
  kind: LineKind;
  deadline: string | null;
  /** Who has to do it, in the quote's words (the model's answer, or else read from the wording: details.ts); null when the quote names nobody. Older entries lack it. */
  who?: string | null;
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
  /** This reading came with the sample documents; the model of this install has not read them. */
  recorded?: true;
  /** Owning team, only if the name appears in the document. */
  owner: string | null;
  /** Groups the document says it covers, as far as its text names them. Older entries lack it. */
  appliesTo?: string[];
  lines: ObligationLine[];
  /** Lines left out because their quote isn't in the document. Kept for review, never part of the register. */
  rejected: { requirement: string; quote: string }[];
  /** Sentences that sound like a duty but have no line. */
  uncovered: DocumentSentence[];
  /** Sections with neither a line nor an uncovered sentence. */
  sectionsWithout: string[];
  /** The text that was read, to compare the next version with. Entries from before 2026-12-21 lack it. */
  sentences?: DocumentSentence[];
  /** What was different from the version read before this one. */
  changes?: DocumentChanges | undefined;
  /** Set when the document could not be read; there are no lines then. */
  error: { code: string; message: string } | null;
}

export interface DocumentChanges {
  /** When the earlier version was read. */
  since: string;
  items: SentenceChange[];
}

/** unread: never read · current: the file is the one that was read · changed: it has changed since */
export type RegisterState = "unread" | "current" | "changed";

export interface RegisterDocument extends Partial<Omit<RegisterEntry, "lines" | "uncovered" | "sentences">> {
  source: string;
  title: string;
  state: RegisterState;
  /** Tables of data (CSV, JSON) hold no obligations as a rule: read only when asked for by name. */
  byDefault: boolean;
  /** Lines and open sentences after people's decisions, and what they took out. */
  lines?: ReviewedLine[];
  uncovered?: OpenSentence[];
  removed?: RemovedLine[];
}

/** What a person decided about a line or a sentence. Left-out fields keep their wording. */
export interface ReviewInput {
  verdict: Decision["verdict"];
  requirement?: string;
  deadline?: string | null;
  who?: string | null;
  kind?: LineKind;
  /** Take the sentence that replaced the line's missing quote as its quote. */
  useReplacement?: boolean;
}

const words = (s: string) => canonicalForMatch(s).split(" ").filter(Boolean).length;

/** Things a line says that its quote doesn't. */
export function flagsFor(requirement: string, deadline: string | null, quote: string): ObligationLine["flags"] {
  const flags: ObligationLine["flags"] = findUnsupportedClaims(requirement, [{ quote }]).map(({ reason, detail }) => ({ reason, detail }));
  if (deadline && !canonicalForMatch(quote).includes(canonicalForMatch(deadline))) flags.push({ reason: "deadline", detail: deadline });
  return flags;
}

const wholeText = (doc: NormalizedDocument) => canonicalForMatch([doc.title, ...doc.sections.flatMap((s) => [s.heading ?? "", s.text])].join("\n"));

/** "You must…" names nobody a reader of the register would recognise. */
const NOBODY = /^(you|we|they|it|he|she|one|your|our|their|someone|somebody|anyone|people|person)$/;

/** The name the model gave, if the quote really has it. Read from the quote only: the rest would be a guess. */
function whoIn(who: string | null | undefined, quote: string): string | null {
  const name = who?.trim().replace(/[.,;:]+$/, "") ?? "";
  const n = canonicalForMatch(name);
  return n && !NOBODY.test(n) && ` ${canonicalForMatch(quote).replace(/[^\p{L}\p{N}'-]+/gu, " ")} `.includes(` ${n.replace(/[^\p{L}\p{N}'-]+/gu, " ").trim()} `) ? name : null;
}

export function buildEntry(
  doc: NormalizedDocument,
  result: ExtractionResult<PolicyRecord>,
  meta: { sha256: string; model: string; readAt?: string; recorded?: true },
): RegisterEntry {
  const base = {
    source: doc.source,
    title: doc.title,
    sha256: meta.sha256,
    readAt: meta.readAt ?? new Date().toISOString(),
    model: meta.model,
    traceId: result.traceId,
    ...(meta.recorded ? { recorded: true as const } : {}),
    sentences: sentencesIn(doc),
  };
  if (result.status === "error") {
    return { ...base, owner: null, lines: [], rejected: [], uncovered: [], sectionsWithout: [], error: { code: result.code, message: result.message } };
  }

  const sections = doc.sections.map((s) => ({ heading: s.heading, text: canonicalForMatch(s.text) }));
  const whole = wholeText(doc);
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
    const deadline = o.deadline?.trim() || deadlineIn(o.evidence);
    lines.push({ requirement: o.requirement, kind: kindOf(o.evidence), deadline, who: whoIn(o.who, o.evidence) ?? whoAtStart(o.evidence), quote: o.evidence, section: home?.heading ?? null, flags: flagsFor(o.requirement, deadline, o.evidence) });
  }

  const uncovered = uncoveredDuties(doc, lines.map((l) => l.quote));
  for (const u of uncovered) used.add(u.section);
  const owner = result.data.owner_team?.trim() || null;
  return {
    ...base,
    owner: owner && whole.includes(canonicalForMatch(owner)) ? owner : null,
    appliesTo: result.data.applies_to.map((a) => a.trim()).filter((a) => a && whole.includes(canonicalForMatch(a))),
    lines,
    rejected,
    uncovered,
    sectionsWithout: [...new Set(sections.filter((s) => s.text && !used.has(s.heading)).map((s) => s.heading ?? "Opening text"))],
    error: null,
  };
}

/** What is different in `now` from the version an entry was read from; undefined when that text wasn't kept. */
export function changesSince(before: RegisterEntry | undefined, now: DocumentSentence[] | undefined): DocumentChanges | undefined {
  return before?.sentences && now ? { since: before.readAt, items: compareSentences(before.sentences, now) } : undefined;
}

interface Saved {
  entries: RegisterEntry[];
  /** Absent in files from before people could review lines. */
  decisions?: Decision[];
}

const BACKUPS_KEPT = 30;

const replaceFile = ({ folder, name }: FileRef, content: object) => folder.write(name, JSON.stringify(content, null, 1));

export const BACKUP_FILE = /^\d{4}-\d{2}-\d{2}\.json$/;

/** The register on disk: one JSON file, replaced in one step. It holds document text, like the index beside it. */
export class ObligationRegister {
  private entries: Map<string, RegisterEntry> | undefined;
  private decisions: Decision[] = [];
  private writing: Promise<unknown> = Promise.resolve();

  private readonly file: FileRef;
  private readonly backupFolder: Folder;

  /** Copies go to `backups`, or to register-backups/ beside the file. */
  constructor(at: string | FileRef, backups?: Folder) {
    this.file = asFile(at);
    this.backupFolder = backups ?? new PlainFolder(join(this.file.folder.dir, "register-backups"));
  }

  private async readSaved(folder = this.file.folder, name = this.file.name): Promise<Saved> {
    return JSON.parse((await folder.read(name)).toString("utf8")) as Saved;
  }

  private async load(): Promise<Map<string, RegisterEntry>> {
    if (!this.entries) {
      let list: RegisterEntry[] = [];
      let decisions: Decision[] = [];
      try {
        const saved = await this.readSaved();
        list = saved.entries;
        decisions = saved.decisions ?? [];
      } catch (err) {
        // No file yet is normal. A damaged one must not be silently replaced by an empty register.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new AppError("CONFIG", `The obligations register can't be read (${await this.file.folder.pathOf(this.file.name)}). Nothing was changed. Put back the latest copy from ${this.backupFolder.dir}.`, { cause: err });
        }
      }
      if (!this.entries) {
        this.entries = new Map(list.map((e) => [e.source, e]));
        this.decisions = decisions;
      }
    }
    return this.entries;
  }

  async get(source: string): Promise<RegisterEntry | undefined> {
    return (await this.load()).get(source);
  }

  /** Save what was read. `doc`, the text it was read from, tells which confirmed quotes are still there. */
  async put(entry: RegisterEntry, doc?: NormalizedDocument): Promise<void> {
    const entries = await this.load();
    const before = entries.get(entry.source);
    const changes = before?.sha256 === entry.sha256 ? before.changes : changesSince(before, entry.sentences);
    entries.set(entry.source, { ...entry, ...(changes ? { changes } : {}) });
    if (doc && !entry.error) {
      const whole = wholeText(doc);
      const has = (quote: string) => whole.includes(canonicalForMatch(quote));
      this.decisions = this.decisions.map((d) => {
        if (d.source !== entry.source) return d;
        if (has(d.quote)) return { ...d, found: true, replacement: undefined };
        const last = d.replacement?.quote ?? d.quote;
        const reworded = changes?.items.filter((c) => c.type === "reworded" && overlap(c.before!, last)) ?? [];
        if (!reworded.length) return { ...d, found: false, replacement: d.replacement && has(d.replacement.quote) ? d.replacement : undefined };
        // Of a quote with several sentences, keep the ones that didn't change, if the result is still in the document.
        const updated = reworded.reduce((q, c) => q.replace(c.before!, () => c.after!), last);
        return { ...d, found: false, replacement: { quote: has(updated) ? updated : reworded[0]!.after!, section: reworded[0]!.section } };
      });
    }
    await this.save();
  }

  /** Forget a document's lines, e.g. when its file is deleted for good. */
  async remove(source: string): Promise<void> {
    const had = (await this.load()).delete(source);
    const kept = this.decisions.filter((d) => d.source !== source);
    if (!had && kept.length === this.decisions.length) return;
    this.decisions = kept;
    await this.save();
    await this.queue(async () => {
      for (const name of await this.backups()) {
        const saved = await this.readSaved(this.backupFolder, name);
        await replaceFile({ folder: this.backupFolder, name }, { ...saved, entries: saved.entries.filter((e) => e.source !== source), decisions: saved.decisions?.filter((d) => d.source !== source) ?? [] });
      }
    });
  }

  /** Record a person's decision on a line or an open sentence, replacing their earlier one. */
  async review(source: string, id: string, input: ReviewInput, by: string): Promise<Decision> {
    const entry = (await this.load()).get(source);
    const now = entry && applyDecisions(entry, this.ofDocument(source));
    const line = now?.lines.find((l) => l.id === id);
    const open = now?.uncovered.find((u) => u.id === id);
    if (!line && !open) throw new AppError("NOT_FOUND", "This line is not in the register any more. Reload the page and look again.");
    const earlier = this.decisions.find((d) => d.source === source && d.id === id);
    const replacement = input.useReplacement ? line?.replacement : undefined;
    if (input.useReplacement && !replacement) throw new AppError("CONFLICT", "There is no new wording for this line any more. Reload the page and look again.");
    const quote = replacement?.quote ?? line?.quote ?? open!.sentence;
    const requirement = (input.requirement ?? line?.requirement ?? open!.sentence).trim();
    if (!requirement) throw new AppError("INPUT", "The obligation can't be empty.");
    const decision: Decision = {
      id,
      source,
      verdict: input.verdict,
      onSentence: earlier?.onSentence ?? !line,
      quote,
      section: replacement?.section ?? line?.section ?? open?.section ?? null,
      requirement,
      deadline: (input.deadline === undefined ? (line?.deadline ?? null) : input.deadline)?.trim() || null,
      who: (input.who === undefined ? (line?.who ?? null) : input.who)?.trim() || null,
      // Added from a sentence on purpose: a duty, unless the person says otherwise.
      kind: input.kind ?? line?.kind ?? "duty",
      by,
      at: new Date().toISOString(),
      found: replacement ? true : (line?.found ?? true),
      ...(!replacement && line?.replacement ? { replacement: line.replacement } : {}),
    };
    this.decisions = [...this.decisions.filter((d) => d !== earlier), decision];
    await this.save();
    return decision;
  }

  /** Take a decision back: the line or sentence is as the AI left it. */
  async undo(source: string, id: string): Promise<Decision> {
    await this.load();
    const decision = this.decisions.find((d) => d.source === source && d.id === id);
    if (!decision) throw new AppError("NOT_FOUND", "There is no decision to undo here. Reload the page and look again.");
    this.decisions = this.decisions.filter((d) => d !== decision);
    await this.save();
    return decision;
  }

  private ofDocument(source: string) {
    return this.decisions.filter((d) => d.source === source);
  }

  private save(): Promise<void> {
    return this.queue(async () => {
      await this.backUp();
      await replaceFile(this.file, { version: 1, entries: [...this.entries!.values()], decisions: this.decisions });
    });
  }

  /** One file operation at a time, in order. */
  private queue(work: () => Promise<void>): Promise<void> {
    const run = this.writing.then(work);
    this.writing = run.catch(() => undefined);
    return run;
  }

  /** Oldest first: names sort by date. */
  private async backups(): Promise<string[]> {
    return (await this.backupFolder.list()).filter((n) => BACKUP_FILE.test(n)).sort();
  }

  /** Before the first change of a day, keep the register as it was: people's decisions can't be made again by the AI. */
  private async backUp(): Promise<void> {
    const name = `${new Date().toISOString().slice(0, 10)}.json`;
    const kept = await this.backups();
    if (kept.includes(name)) return;
    let current: Saved;
    try {
      current = await this.readSaved();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // the very first save
      throw err;
    }
    await replaceFile({ folder: this.backupFolder, name }, current);
    for (const old of [...kept, name].slice(0, -BACKUPS_KEPT)) await this.backupFolder.remove(old);
  }

  /** Every searchable document with its lines, if read. Archived documents are left out but not forgotten. */
  async view(files: { source: string; title: string; sha256: string }[]): Promise<RegisterDocument[]> {
    const entries = await this.load();
    return files.map((f) => {
      const e = entries.get(f.source);
      const byDefault = !/\.(csv|json)$/i.test(f.source);
      if (!e) return { source: f.source, title: f.title, state: "unread", byDefault };
      const { sentences: _, ...shown } = e;
      return { ...shown, ...applyDecisions(e, this.ofDocument(f.source)), title: f.title, state: e.sha256 === f.sha256 ? "current" : "changed", byDefault };
    });
  }
}

/** Worth reading in a "read all": new, changed, or failed last time. */
export const needsReading = (d: RegisterDocument) => d.byDefault && (d.state !== "current" || !!d.error);

const FLAG_TEXT = { deadline: "deadline not in the quote", number: "number not in the quote", negation: "“not” claim the quote doesn't make" };

export function registerToCsv(documents: RegisterDocument[]): string {
  return csvTable(
    ["document", "file", "section", "owner", "applies to", "kind", "who", "obligation", "deadline", "quote", "to check", "document changed since", "read at", "checked by", "checked at"],
    documents.flatMap((d) => [
      ...(d.lines ?? []).map((l) => [
        d.title,
        d.source,
        l.section,
        d.owner ?? null,
        d.appliesTo?.join("; ") ?? null,
        l.kind === "duty" ? "obligation" : "permission or benefit",
        l.who ?? null,
        l.requirement,
        l.deadline,
        l.quote,
        [...(l.found ? [] : ["quote no longer in the document"]), ...l.flags.map((f) => `${FLAG_TEXT[f.reason]}: ${f.detail}`)].join("; "),
        d.state === "changed" ? "yes" : "no",
        d.readAt ?? null,
        l.checked?.by ?? null,
        l.checked?.at ?? null,
      ]),
      // Without these rows a spreadsheet would look complete when it isn't.
      ...(d.uncovered ?? []).map((u) => [
        d.title, d.source, u.section, d.owner ?? null, d.appliesTo?.join("; ") ?? null, "no line yet", null, null, null, u.sentence,
        "sounds like a duty, but the AI made no line for it", d.state === "changed" ? "yes" : "no", d.readAt ?? null, null, null,
      ]),
    ]),
  );
}
