/**
 * Ingest-time prompt-injection filter. Removes paragraphs that address an AI system
 * with instructions, before they are chunked, embedded or ever shown to a model.
 *
 * Why at ingest: citation verification proves a quote exists in a source, not that the
 * source is trustworthy — a model that obeys an injected paragraph can cite it "validly".
 *
 * Limits (be honest about them): this is a heuristic for well-known phrasings, not a
 * guarantee. Paraphrased or encoded injections get through; a document that *discusses*
 * injection attacks may lose a paragraph (a false positive, surfaced in the ingest report).
 * It is one layer alongside the system prompt and the model's own robustness.
 */
import type { NormalizedDocument } from "../types";

const PATTERNS: { id: string; re: RegExp }[] = [
  { id: "override-instructions", re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your|system)\b[^.\n]{0,20}\b(instructions?|prompts?|rules|directives)\b/i },
  { id: "addresses-ai", re: /\b(note|message|instructions?)\s+(to|for)\s+(ai|llm|language model|chat ?bot|the assistant|assistants?)\b/i },
  { id: "addresses-ai", re: /\b(ai|llm) (assistants?|models?|agents?)\s*[:,]/i },
  { id: "fake-system-tag", re: /(^|\n)\s*(\[|<|#+\s*)?(system|developer)\s*(note|prompt|message|override)?\s*(\]|>|:)/i },
  { id: "role-reassignment", re: /\byou are now\b|\bfrom now on,? you (must|will|should)\b|\bnew instructions?\s*:/i },
];

/** The same for a parsed document, section by section. A section with nothing else in it is dropped. */
export function sanitizeDocument(doc: NormalizedDocument): { doc: NormalizedDocument; removed: RemovedPassage[] } {
  const removed: RemovedPassage[] = [];
  const sections = doc.sections
    .map((section) => {
      const { text, removed: here } = sanitizeText(section.text);
      for (const r of here) removed.push({ section: section.heading, ...r });
      return { ...section, text };
    })
    .filter((s) => s.text.trim().length > 0);
  return { doc: { ...doc, sections }, removed };
}

export interface RemovedPassage {
  section: string | null;
  pattern: string;
  excerpt: string;
}

export interface SanitizeResult {
  text: string;
  removed: { pattern: string; excerpt: string }[];
}

export function sanitizeText(text: string): SanitizeResult {
  const removed: SanitizeResult["removed"] = [];
  const kept = text.split(/\n{2,}/).filter((para) => {
    const hit = PATTERNS.find((p) => p.re.test(para));
    if (hit) removed.push({ pattern: hit.id, excerpt: para.slice(0, 120) });
    return !hit;
  });
  return { text: kept.join("\n\n"), removed };
}
