import type { Chunk, NormalizedDocument } from "../types";

export interface ChunkOptions {
  maxChars: number;
  overlapChars: number;
}

/**
 * Structure-first chunking: never cross a section boundary (keeps headings meaningful
 * as metadata), pack paragraphs → sentences → words greedily up to maxChars, and
 * carry trailing units forward as overlap so facts split across a boundary survive.
 */
export function chunkDocument(doc: NormalizedDocument, opts: ChunkOptions): Chunk[] {
  const chunks: Chunk[] = [];
  for (const section of doc.sections) {
    for (const text of packUnits(splitUnits(section.text, opts.maxChars), opts)) {
      const chunkIndex = chunks.length;
      chunks.push({
        id: `${doc.source}#${chunkIndex}`,
        source: doc.source,
        title: doc.title,
        section: section.heading,
        chunkIndex,
        text,
      });
    }
  }
  return chunks;
}

/** Text that gets embedded: a small contextual header improves retrieval for terse chunks (CSV rows, short sections). */
export function embeddingText(chunk: Chunk): string {
  const header = [chunk.title, chunk.section].filter(Boolean).join(" — ");
  return header ? `${header}\n${chunk.text}` : chunk.text;
}

function splitUnits(text: string, maxChars: number): string[] {
  const units: string[] = [];
  for (const para of text.split(/\n{2,}/)) {
    if (para.length <= maxChars) {
      units.push(para);
      continue;
    }
    for (const sentence of para.split(/(?<=[.!?])\s+/)) {
      if (sentence.length <= maxChars) units.push(sentence);
      else units.push(...hardSplit(sentence, maxChars));
    }
  }
  return units.filter((u) => u.trim().length > 0);
}

function hardSplit(text: string, maxChars: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(" ", maxChars);
    if (cut < maxChars / 2) cut = maxChars;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

function packUnits(units: string[], { maxChars, overlapChars }: ChunkOptions): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let currentLen = 0;
  let freshUnits = 0; // units not carried over as overlap

  const joinedLen = (parts: string[]) => parts.reduce((n, p) => n + p.length, 0) + Math.max(0, parts.length - 1) * 2;

  for (const unit of units) {
    const nextLen = currentLen + (current.length ? 2 : 0) + unit.length;
    if (current.length && nextLen > maxChars) {
      out.push(current.join("\n\n"));
      // Carry trailing units as overlap, but only if the new unit still fits.
      const carry: string[] = [];
      for (let i = current.length - 1; i >= 0; i--) {
        const candidate = [current[i]!, ...carry];
        if (joinedLen(candidate) > overlapChars || joinedLen([...candidate, unit]) > maxChars) break;
        carry.unshift(current[i]!);
      }
      current = carry;
      currentLen = joinedLen(carry);
      freshUnits = 0;
    }
    current.push(unit);
    currentLen = joinedLen(current);
    freshUnits += 1;
  }
  if (current.length && freshUnits > 0) out.push(current.join("\n\n"));
  return out;
}
