/**
 * People's decisions on the register: a line confirmed (possibly reworded), a line removed, a missed duty
 * added from its sentence, or a sentence marked as no duty.
 *
 * Decisions are kept apart from what the AI read, so reading a document again doesn't lose them. They are
 * matched to the new lines by quote. Where the match isn't certain, both are shown: a line shown twice costs
 * a glance, a duty hidden by mistake costs more.
 */
import { createHash } from "node:crypto";
import { canonicalForMatch } from "../ingest/normalize";
import type { LineKind } from "./duties";
import { flagsFor, type ObligationLine, type RegisterEntry } from "./register";

export interface Decision {
  /** Id of the line or sentence it was made on; it stays the line's id from then on. */
  id: string;
  source: string;
  verdict: "confirmed" | "removed";
  /** Made on a sentence without a line, not on a line of the AI's. */
  onSentence: boolean;
  /** From the document, never typed by a person. */
  quote: string;
  section: string | null;
  requirement: string;
  deadline: string | null;
  /** As the person left it: who a duty falls on can be plain from the context, so it isn't held to the quote. */
  who?: string | null;
  kind: LineKind;
  by: string;
  at: string;
  /** Whether the quote was in the document when it was last read. */
  found: boolean;
  /** The sentence that took the quote's place, when the quote is gone and one resembles it. */
  replacement?: { quote: string; section: string | null } | undefined;
}

export interface ReviewedLine extends ObligationLine {
  id: string;
  /** False when a confirmed line's quote is no longer in the document. */
  found: boolean;
  replacement?: Decision["replacement"];
  /** Who confirmed the line, or null when nobody has looked at it. */
  checked: { by: string; at: string } | null;
}
export interface OpenSentence {
  id: string;
  sentence: string;
  section: string | null;
}
export interface RemovedLine {
  id: string;
  text: string;
  by: string;
  at: string;
}
export interface Reviewed {
  lines: ReviewedLine[];
  uncovered: OpenSentence[];
  removed: RemovedLine[];
}

const idOf = (source: string, quote: string, requirement: string) =>
  createHash("sha256").update(JSON.stringify([source, canonicalForMatch(quote), canonicalForMatch(requirement)])).digest("hex").slice(0, 16);
export const overlap = (a: string, b: string) => {
  const [x, y] = [canonicalForMatch(a), canonicalForMatch(b)];
  return x.includes(y) || y.includes(x);
};

/** What the AI read, with people's decisions applied. */
export function applyDecisions(entry: RegisterEntry, decisions: Decision[]): Reviewed {
  const read = entry.lines.map((line) => ({ line, id: idOf(entry.source, line.quote, line.requirement), decision: undefined as Decision | undefined }));
  const open = new Set(decisions);
  for (const r of read) {
    r.decision = decisions.find((d) => d.id === r.id);
    if (r.decision) open.delete(r.decision);
  }
  // Read again, the AI may word a line differently. Same quote and only one candidate: the same line.
  for (const d of [...open]) {
    const same = read.filter((r) => overlap(r.line.quote, d.quote));
    if (same.length === 1 && !same[0]!.decision) {
      same[0]!.decision = d;
      open.delete(d);
    }
  }

  const removed: RemovedLine[] = [];
  const gone = (d: Decision) => removed.push({ id: d.id, text: d.requirement, by: d.by, at: d.at });
  const confirmed = (d: Decision): ReviewedLine => ({
    id: d.id,
    requirement: d.requirement,
    kind: d.kind,
    deadline: d.deadline,
    who: d.who ?? null,
    quote: d.quote,
    section: d.section,
    flags: flagsFor(d.requirement, d.deadline, d.quote),
    found: d.found,
    ...(d.replacement ? { replacement: d.replacement } : {}),
    checked: { by: d.by, at: d.at },
  });
  const lines: ReviewedLine[] = [];
  for (const { line, id, decision } of read) {
    if (!decision) lines.push({ ...line, id, found: true, checked: null });
    else if (decision.verdict === "confirmed") lines.push(confirmed(decision));
    else gone(decision);
  }
  // Confirmed by a person, not read by the AI this time: it stays.
  for (const d of open) if (d.verdict === "confirmed") lines.push(confirmed(d));

  // A quote that is gone covers nothing: its other sentences may still be in the document, without a line.
  const kept = lines.filter((l) => l.checked).flatMap((l) => (l.found ? [l.quote] : l.replacement ? [l.replacement.quote] : []));
  const uncovered: OpenSentence[] = [];
  for (const u of entry.uncovered) {
    if (kept.some((q) => overlap(q, u.sentence))) continue;
    // Only a decision on the sentence itself closes it: a removed line may have shared it with another duty.
    const closed = [...open].find((d) => d.verdict === "removed" && d.onSentence && canonicalForMatch(d.quote) === canonicalForMatch(u.sentence));
    if (closed) gone(closed);
    else uncovered.push({ id: idOf(entry.source, u.sentence, ""), ...u });
  }
  return { lines, uncovered, removed };
}
