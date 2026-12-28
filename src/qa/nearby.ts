import { numbersIn, splitSentences } from "./claims";
import type { VerifiedCitation } from "./schema";

/**
 * A period, amount or percentage that stands in the same paragraph as a quote, seems to be about the question, and is
 * not in the answer. "Up to 90 days" can be quoted word for word while the sentence before it says "within 14 days".
 *
 * It compares words and numbers, not meaning, so it is shown as something to read, never as a failed check:
 *   - only figures of a kind the answer gives too (a period next to a period, money next to money);
 *   - only sentences that share at least two words with the question, or the price of a headset would be pointed out
 *     beside every question about monitors;
 *   - only the paragraph around a quote, and only English units.
 */
export interface NearbyFigure {
  /** The figure as the document has it, e.g. "14 days". */
  figure: string;
  sentence: string;
}

const NUM = String.raw`(?:\d[\d,.]*\d|\d|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|sixty|ninety)`;
const PERIOD = new RegExp(String.raw`\b${NUM}(?:st|nd|rd|th)?[ -](?:(?:working|business|calendar|full|consecutive)[ -])?(minute|hour|day|week|month|year)s?\b`, "gi");
const MONEY = new RegExp(String.raw`(?:\b(?:EUR|USD|GBP|CHF)|[€$£])\s?${NUM}\b|\b${NUM}\s?(?:(?:EUR|USD|GBP|CHF|euros?|dollars?|pounds?)\b|[€$£])`, "gi");
const PERCENT = new RegExp(String.raw`\b${NUM}\s?(?:%|percent\b|per cent\b)`, "gi");

/** The same length of time in other words is the same figure: 24 hours and 1 day, 2 weeks and 14 days. */
const UNITS: Record<string, [string, number]> = {
  minute: ["min", 1], hour: ["min", 60], day: ["min", 1440], week: ["min", 10080], month: ["month", 1], year: ["month", 12],
};

function figuresIn(text: string): { kind: string; key: string; text: string }[] {
  const out: { kind: string; key: string; text: string }[] = [];
  for (const m of text.matchAll(PERIOD)) {
    const [base, times] = UNITS[m[1]!.toLowerCase()]!;
    out.push({ kind: "period", key: `${Number(numbersIn(m[0])[0]) * times}${base}`, text: m[0] });
  }
  for (const m of text.matchAll(MONEY)) out.push({ kind: "money", key: `${numbersIn(m[0])[0]} money`, text: m[0] });
  for (const m of text.matchAll(PERCENT)) out.push({ kind: "percent", key: `${numbersIn(m[0])[0]}%`, text: m[0] });
  return out;
}

const COMMON = new Set(
  "the and are can may must does our how many much long what when who which where why after before per from for with you your have has get will should there that this than into not any all its day days week weeks month months year years hour hours".split(" "),
);
/** Rough word stems: "submit", "submitted" and "submitting" count as one word. */
function topicWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/\p{L}{3,}/gu) ?? [];
  return new Set(words.filter((w) => !COMMON.has(w)).map((w) => w.replace(/(?:ing|ed|es|s)$/, "").slice(0, 6)));
}

const SHARED_WORDS = 2;

export function findNearbyFigures(question: string, answer: string, citations: Pick<VerifiedCitation, "quote" | "context">[]): NearbyFigure[] {
  const given = figuresIn(answer);
  const kinds = new Set(given.map((f) => f.kind));
  // What the reader has already been told, or sees marked as a quote.
  const known = new Set([...given, ...figuresIn(question), ...citations.flatMap((c) => figuresIn(c.quote))].map((f) => f.key));
  const asked = topicWords(question);
  const out: NearbyFigure[] = [];
  for (const { context } of citations) {
    for (const sentence of (context?.text ?? "").split("\n").flatMap(splitSentences)) {
      const shared = [...topicWords(sentence)].filter((w) => asked.has(w)).length;
      if (shared < SHARED_WORDS) continue;
      for (const f of figuresIn(sentence)) {
        if (!kinds.has(f.kind) || known.has(f.key)) continue;
        known.add(f.key);
        out.push({ figure: f.text, sentence });
      }
    }
  }
  return out;
}
