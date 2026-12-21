/**
 * What changed between two versions of a document, sentence by sentence. Compares text only, no model, so
 * it is complete and shown at once: every sentence that is new, gone or reworded is listed.
 *
 * "Reworded" is a guess from shared words ("within 30 days" → "within 14 days"). A wrong guess shows two
 * unrelated sentences side by side; it never leaves one out.
 */
import { canonicalForMatch } from "../ingest/normalize";
import { soundsLikeDuty, type DocumentSentence } from "./duties";

export interface SentenceChange {
  type: "new" | "gone" | "reworded";
  before: string | null;
  after: string | null;
  section: string | null;
  /** Either version sounds like a duty. */
  duty: boolean;
}

/** Share of words two sentences must have in common to count as one reworded. */
const SAME = 0.6;

export function compareSentences(before: DocumentSentence[], after: DocumentSentence[]): SentenceChange[] {
  const left = without(before, after);
  const right = without(after, before);
  const pairs = left
    .flatMap((b) => right.map((a) => ({ b, a, score: shared(b.sentence, a.sentence) })))
    .filter((p) => p.score >= SAME)
    .sort((x, y) => y.score - x.score);
  const partner = new Map<DocumentSentence, DocumentSentence>();
  const taken = new Set<DocumentSentence>();
  for (const { b, a } of pairs) {
    if (partner.has(a) || taken.has(b)) continue;
    partner.set(a, b);
    taken.add(b);
  }
  const change = (type: SentenceChange["type"], b: DocumentSentence | undefined, a: DocumentSentence | undefined): SentenceChange => ({
    type,
    before: b?.sentence ?? null,
    after: a?.sentence ?? null,
    section: (a ?? b)!.section,
    duty: [a, b].some((s) => s && soundsLikeDuty(s.sentence)),
  });
  const changes = [
    ...right.map((a) => (partner.has(a) ? change("reworded", partner.get(a), a) : change("new", undefined, a))),
    ...left.filter((b) => !taken.has(b)).map((b) => change("gone", b, undefined)),
  ];
  return [...changes.filter((c) => c.duty), ...changes.filter((c) => !c.duty)];
}

/** Sentences of `a` that `b` doesn't have; a sentence said twice in one and once in the other counts once. */
function without(a: DocumentSentence[], b: DocumentSentence[]): DocumentSentence[] {
  const left = new Map<string, number>();
  for (const s of b) left.set(canonicalForMatch(s.sentence), (left.get(canonicalForMatch(s.sentence)) ?? 0) + 1);
  return a.filter((s) => {
    const k = canonicalForMatch(s.sentence);
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    return n === 0;
  });
}

function shared(a: string, b: string): number {
  const words = (s: string): string[] => canonicalForMatch(s).match(/[\p{L}\p{N}]+/gu) ?? [];
  const [x, y] = [words(a), words(b)];
  const rest = [...y];
  let common = 0;
  for (const w of x) {
    const i = rest.indexOf(w);
    if (i < 0) continue;
    rest.splice(i, 1);
    common += 1;
  }
  return x.length + y.length ? (2 * common) / (x.length + y.length) : 0;
}
