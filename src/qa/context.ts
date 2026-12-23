import { canonicalForMatch } from "../ingest/normalize";

/**
 * A verified quote inside its paragraph, for the page to show. A quote can be real and still mislead when the sentence
 * next to it matters more ("later than 90 days is not reimbursed", right after "within 14 days"). Checking the words
 * can't see that; a reader who sees the paragraph can. Taken from the document text in code, never from the model.
 */
export interface QuoteContext {
  text: string;
  /** Where the quoted words are in `text`. */
  start: number;
  end: number;
  /** The paragraph goes on before or after `text`. */
  cutBefore?: true;
  cutAfter?: true;
}

const MAX_CHARS = 600;

/** Undefined if the exact place can't be found; the quote is then shown on its own, as it was verified. */
export function quoteInContext(passage: string, quote: string): QuoteContext | undefined {
  const found = pattern(quote)?.exec(passage);
  if (!found || canonicalForMatch(found[0]) !== canonicalForMatch(quote)) return undefined;
  const [from, to] = [found.index, found.index + found[0].length];

  // The paragraph around it: up to the nearest blank lines.
  const blankBefore = [...passage.slice(0, from).matchAll(/\n[ \t]*\n/g)].at(-1);
  const blankAfter = /\n[ \t]*\n/.exec(passage.slice(to));
  const first = blankBefore ? blankBefore.index + blankBefore[0].length : 0;
  const last = blankAfter ? to + blankAfter.index : passage.length;

  // A long one is shortened to whole sentences or lines near the quote, taking from both sides in turn.
  const stops = [...passage.slice(first, last).matchAll(/(?<=[.!?])\s+|\n/g)].map((m) => ({ end: first + m.index, next: first + m.index + m[0].length }));
  let [a, b] = [stops.findLast((s) => s.next <= from)?.next ?? first, stops.find((s) => s.end >= to)?.end ?? last];
  for (let grew = true; grew; ) {
    grew = false;
    if (b < last) {
      const next = stops.find((s) => s.end > b)?.end ?? last;
      if (next - a <= MAX_CHARS) [b, grew] = [next, true];
    }
    if (a > first) {
      const next = stops.findLast((s) => s.next < a)?.next ?? first;
      if (b - next <= MAX_CHARS) [a, grew] = [next, true];
    }
  }
  const text = passage.slice(a, b).trimEnd();
  return { text, start: from - a, end: to - a, ...(a > first ? { cutBefore: true as const } : {}), ...(b < last ? { cutAfter: true as const } : {}) };
}

/** The same differences canonicalForMatch ignores: case, spacing, quote marks, dashes, markdown emphasis. */
function pattern(quote: string): RegExp | undefined {
  const words = quote.replace(/[*_`]/g, "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  const char = (c: string) =>
    /['‘’‛]/.test(c) ? "['‘’‛]" : /["“”‟]/.test(c) ? '["“”‟]' : /[-‐-―]/.test(c) ? "[-‐-―]" : c.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  return new RegExp(words.map((w) => [...w].map(char).join("[*_`]*")).join("[\\s*_`]+"), "iu");
}
