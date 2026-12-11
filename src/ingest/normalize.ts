/**
 * Canonical text form used for chunking AND for citation verification.
 * Keeping one normalizer for both is what makes quote checks reliable.
 */
export function normalizeText(input: string): string {
  return input
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(/[​-‍﻿]/g, "") // zero-width chars
    .replace(/ /g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Looser form for substring matching: case, quotes, dashes, whitespace and markdown emphasis don't matter. */
export function canonicalForMatch(input: string): string {
  return normalizeText(input)
    .toLowerCase()
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”‟]/g, '"')
    .replace(/[‐-―]/g, "-")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
