/**
 * Word checks for the obligations register: does a sentence sound like a duty, and is a line a duty at all?
 *
 * Both look at wording only, so they are pointers for a person and never change the register by themselves.
 * They know English, miss duties stated as plain facts ("your manager assigns a buddy"), and point at some
 * sentences that are no duty. Measured results are in docs/DEPLOYMENT.md.
 */
import { canonicalForMatch } from "../ingest/normalize";
import { splitSentences } from "../qa/claims";
import type { NormalizedDocument } from "../types";

/** Wording that binds someone. */
const DUTY =
  /\b(must|mustn't|shall|should|shouldn't|ought to|needs?( to)?|have to|has to|requires?|required|mandatory|obliged|obligated|responsible for|never|do not|don't|may not|cannot|can't|may only|can only|not (allowed|permitted)|prohibited|forbidden|please|due|payable|ensure|make sure|subject to|approval)\b/;
/** A list item or sentence that starts with an order. */
const ORDER =
  /^(always|only|use|keep|return|report|submit|follow|complete|send|notify|inform|tell|store|lock|avoid|check|provide|record|sign|register|update|delete|remove|confirm|request|review|pay|book|wear|save|back up)\b/;
/** A time limit: "within 30 days", "45 days from", "no later than", "by March 31". */
const UNIT = "(?:minutes?|hours?|(?:working |business |calendar )?(?:days?|weeks?|months?|years?))";
const LIMIT = new RegExp(
  `\\bwithin (?:\\w+ ){1,2}${UNIT}|\\b\\w+ ${UNIT} (?:from|after|before|in advance|prior|notice)\\b|\\bno later than\\b|\\bat the latest\\b|\\bby (?:the end of|\\d{1,2} |(?:january|february|march|april|may|june|july|august|september|october|november|december) \\d)`,
);
/** Wording that allows or gives something. */
const PERMISSION = /\b(may|can|receives?|accrues?|entitled|eligible|allowed|permitted|reimbursed|optional)\b/;

export type LineKind = "duty" | "permission";

/** A permission or benefit only if the quote allows or gives something and binds nobody; otherwise a duty. */
export function kindOf(quote: string): LineKind {
  const q = canonicalForMatch(quote);
  return PERMISSION.test(q) && !DUTY.test(q) ? "permission" : "duty";
}

export function soundsLikeDuty(sentence: string): boolean {
  const s = canonicalForMatch(sentence).replace(/^(?:[-•]|\d+[.)])\s*/, "");
  return DUTY.test(s) || ORDER.test(s) || LIMIT.test(s);
}

/** Sentences of a section; a list item stands on its own, a wrapped line does not. */
function sentencesOf(text: string): string[] {
  return text
    .split(/\n{2,}|\n(?=\s*(?:[-*•]|\d+[.)])\s)/)
    .flatMap((block) => splitSentences(block.replace(/\s*\n\s*/g, " ")))
    .map((s) => s.replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim())
    .filter((s) => canonicalForMatch(s).split(" ").length > 1);
}

export interface DocumentSentence {
  sentence: string;
  section: string | null;
}

/** Every sentence of a document, in order, with the page or heading it is under. */
export function sentencesIn(doc: NormalizedDocument): DocumentSentence[] {
  return doc.sections.flatMap(({ heading, text }) => sentencesOf(text).map((sentence) => ({ sentence, section: heading })));
}

/** Sentences that sound like a duty and that no line quotes, whole or in part. */
export function uncoveredDuties(doc: NormalizedDocument, quotes: string[]): DocumentSentence[] {
  const found = new Map<string, DocumentSentence>();
  const quoted = quotes.map(canonicalForMatch);
  const quotedSentences = quotes.flatMap(sentencesOf).map(canonicalForMatch);
  for (const { sentence, section } of sentencesIn(doc)) {
    const s = canonicalForMatch(sentence);
    const covered = quoted.some((q) => q.includes(s)) || quotedSentences.some((q) => s.includes(q));
    if (!covered && soundsLikeDuty(sentence) && !found.has(s)) found.set(s, { sentence, section });
  }
  return [...found.values()];
}
