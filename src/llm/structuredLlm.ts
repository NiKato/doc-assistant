import type { z } from "zod";
import type { TokenUsage } from "../types";

/** Provider-neutral port. QA and extraction depend on this, not on the SDK — so tests use a fake. */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface StructuredRequest<S extends z.ZodType> {
  system: string;
  messages: ChatTurn[];
  schema: S;
  /** Short label for logs, e.g. "qa.answer". */
  purpose: string;
}

export interface StructuredResponse<T> {
  data: T;
  rawText: string;
  usage: TokenUsage;
  model: string;
  servedByFallback: boolean;
}

export interface StructuredLlm {
  readonly model: string;
  generate<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>>;
  /**
   * Get ready for requests that start like this one: load the model and read the fixed instructions.
   * Only for models that need it (local ones). Must not change what generate() returns.
   */
  prepare?(req: Omit<StructuredRequest<z.ZodType>, "purpose">): Promise<void>;
}
