/**
 * Claim check: does the answer say things its verified quotes don't?
 *
 * Citation verification proves each quote is real. It does not prove the answer stays within those quotes:
 * a model can cite two real sentences and add a third claim of its own. This check catches the two kinds of
 * added claim that are cheap to detect exactly and costly when wrong:
 *
 *   - number: a number in the answer that appears in no verified quote and not in the question
 *     ("100 EUR" when the quote that said so was rejected; "60 EUR" worked out by the model);
 *   - negation: a sentence that says something is not so ("do not need approval") when none of the
 *     verified quotes contains a negation at all.
 *
 * It is a lexical check, not an understanding of meaning: it cannot see a wrong claim that uses only words
 * and numbers from the quotes, and a correct "no" drawn from a positive rule ("only on Tuesdays") is
 * flagged. Flags are warnings shown next to the answer, never silent edits.
 */
import type { VerifiedCitation } from "./schema";

export interface UnsupportedClaim {
  sentence: string;
  reason: "number" | "negation";
  /** The number not found, or the negation word. */
  detail: string;
}

const NUMBER_WORDS: Record<string, string> = {
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15", sixteen: "16", seventeen: "17", eighteen: "18",
  nineteen: "19", twenty: "20", thirty: "30", forty: "40", fifty: "50", sixty: "60", ninety: "90", hundred: "100",
};

const NEGATIONS = /\b(not|no|nobody|nothing|nowhere|never|none|neither|nor|without|cannot|can't|don't|doesn't|didn't|isn't|aren't|won't|wouldn't|shouldn't|mustn't|needn't)\b/i;

/** Numbers as normalized strings: "5,800" → "5800", "2.5" → "2.5", "two" → "2", "50%" → "50". */
export function numbersIn(text: string): string[] {
  const out: string[] = [];
  const t = text.replace(/’/g, "'");
  for (const m of t.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    let n = m[0].replace(/,(?=\d{3}\b)/g, "").replace(/,$/, "");
    n = n.replace(/\.0+$/, "");
    out.push(n);
  }
  for (const m of t.toLowerCase().matchAll(/\b[a-z]+\b/g)) {
    const d = NUMBER_WORDS[m[0]];
    if (d) out.push(d);
  }
  return out;
}

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function findUnsupportedClaims(answer: string, citations: Pick<VerifiedCitation, "quote">[], question = ""): UnsupportedClaim[] {
  const quotes = citations.map((c) => c.quote).join("\n");
  const known = new Set([...numbersIn(quotes), ...numbersIn(question)]);
  const quotesNegate = NEGATIONS.test(quotes.replace(/’/g, "'"));
  const out: UnsupportedClaim[] = [];
  for (const sentence of splitSentences(answer)) {
    const missing = [...new Set(numbersIn(sentence))].filter((n) => !known.has(n));
    for (const n of missing) out.push({ sentence, reason: "number", detail: n });
    const neg = NEGATIONS.exec(sentence.replace(/’/g, "'"));
    if (neg && !quotesNegate) out.push({ sentence, reason: "negation", detail: neg[0] });
  }
  return out;
}
