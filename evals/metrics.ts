import { canonicalForMatch } from "../src/ingest/normalize";

export const includesFact = (text: string, fact: string) => canonicalForMatch(text).includes(canonicalForMatch(fact));

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

export const ratio = (num: number, den: number) => (den === 0 ? null : Math.round((num / den) * 1000) / 1000);

/** Rank (1-based) of the first hit whose source is expected, or null. */
export function firstRelevantRank(hitSources: string[], expected: string[]): number | null {
  const i = hitSources.findIndex((s) => expected.includes(s));
  return i === -1 ? null : i + 1;
}

export function fieldMatches(actual: unknown, expected: unknown): boolean {
  const options = Array.isArray(expected) ? expected : [expected];
  return options.some((opt) => {
    if (opt === null) return actual === null;
    if (typeof actual !== "string" || typeof opt !== "string") return actual === opt;
    return canonicalForMatch(actual) === canonicalForMatch(opt);
  });
}

/** A chunk section matches an expected one exactly or as the last part of its heading path ("plans > Plus Health Plan"). */
export function sectionMatches(section: string | null, expected: string): boolean {
  if (section === null) return false;
  const a = section.toLowerCase();
  const e = expected.toLowerCase();
  return a === e || a.endsWith(` > ${e}`);
}

/**
 * For each expected section: the 1-based rank of the first hit from an expected source with that
 * section, or null if it isn't in the hits. The max of these is the "evidence rank": the smallest
 * top-k at which the model would see every passage the answer needs.
 */
export function evidenceRanks(
  hits: { source: string; section: string | null }[],
  sources: string[] | undefined,
  sections: string[],
): (number | null)[] {
  return sections.map((expected) => {
    const i = hits.findIndex((h) => (!sources || sources.includes(h.source)) && sectionMatches(h.section, expected));
    return i === -1 ? null : i + 1;
  });
}
