/**
 * Reuse of earlier results: the same question against the same document text gets the result that was
 * already produced and checked, without another model call. "The same text" means what the asker may read: somebody
 * who can't read every document never gets an answer that came from one of the others.
 *
 * Held in memory only, so question and answer text gets no new place on disk whatever the audit setting,
 * and a restart (the only way to change model or settings) starts empty.
 */
import type { QaResult } from "./schema";

const MAX_ENTRIES = 500;

/**
 * Only differences that can't change the meaning are ignored: spacing, closing punctuation, and the case
 * of the first letter. "US" and "us", or a reworded question, are different questions.
 */
export function questionKey(question: string): string {
  const q = question.normalize("NFC").trim().replace(/\s+/g, " ").replace(/[\s?.!]+$/, "");
  return q.charAt(0).toLowerCase() + q.slice(1);
}

/**
 * Results worth repeating. Left out: errors, declines the search gate already makes without the model,
 * answers withheld or flagged by a check (a second try may do better).
 */
export function isReusable(r: QaResult): boolean {
  switch (r.status) {
    case "answered":
      return r.citationIssues.length === 0 && r.unsupportedClaims.length === 0;
    case "insufficient_context":
      return r.decidedBy === "model";
    case "needs_clarification":
      return true;
    case "error":
      return false;
  }
}

export class AnswerMemory {
  private readonly entries = new Map<string, { result: QaResult; answeredAt: string }>();
  /** Fingerprint of all document text when the entries were made. Any change to it empties the memory. */
  private documents: string | undefined;

  constructor(private readonly max = MAX_ENTRIES) {}

  /** `readable`: fingerprint of the part the asker may read. */
  get(question: string, documents: string, readable = documents): { result: QaResult; answeredAt: string } | undefined {
    if (documents !== this.documents) return undefined;
    const key = JSON.stringify([readable, questionKey(question)]);
    const hit = this.entries.get(key);
    if (hit) {
      // Re-insert: a Map keeps insertion order, so the first key is always the least recently used.
      this.entries.delete(key);
      this.entries.set(key, hit);
    }
    return hit;
  }

  /** Remember a result, or forget the earlier one if the new one isn't fit to repeat. */
  put(question: string, documents: string, result: QaResult, readable = documents, answeredAt = new Date().toISOString()): void {
    if (documents !== this.documents) {
      this.entries.clear();
      this.documents = documents;
    }
    const key = JSON.stringify([readable, questionKey(question)]);
    this.entries.delete(key);
    if (!isReusable(result)) return;
    this.entries.set(key, { result, answeredAt });
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }
}
