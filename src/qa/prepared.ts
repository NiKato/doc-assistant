/**
 * Answers written beforehand by the model for a demo (npm run demo), so the audience doesn't wait for them.
 *
 * They are real results that passed every check, and the page says when they were prepared. One is only given for the
 * same question, the same document text and the same model; anything else goes to the model as usual.
 */
import { readFileSync } from "node:fs";
import { AppError } from "../errors";
import { isReusable, questionKey } from "./reuse";
import type { QaResult } from "./schema";

export interface PreparedAnswer {
  /** Fingerprint of the document text it was written from (JsonVectorStore.contentHash). */
  documents: string;
  /** Provider and model, e.g. "ollama:qwen2.5:7b". */
  model: string;
  answeredAt: string;
  result: QaResult;
}

export class PreparedAnswers {
  constructor(
    private readonly entries: PreparedAnswer[],
    private readonly model: string,
  ) {}

  static load(path: string | undefined, model: string): PreparedAnswers {
    if (!path) return new PreparedAnswers([], model);
    try {
      return new PreparedAnswers((JSON.parse(readFileSync(path, "utf8")) as { answers: PreparedAnswer[] }).answers.filter((a) => isReusable(a.result)), model);
    } catch (err) {
      throw new AppError("CONFIG", `The prepared answers can't be read (${path}).`, { cause: err });
    }
  }

  get(question: string, documents: string): { result: QaResult; answeredAt: string; prepared: true } | undefined {
    const key = questionKey(question);
    const hit = this.entries.find((a) => a.documents === documents && a.model === this.model && questionKey(a.result.question) === key);
    return hit && { result: hit.result, answeredAt: hit.answeredAt, prepared: true };
  }
}
