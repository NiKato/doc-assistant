/**
 * One error type with a machine-readable code. Callers (API handlers, CLI, evals)
 * branch on `code` instead of string-matching messages.
 */
export type ErrorCode =
  | "CONFIG"
  | "INPUT"
  | "INDEX_MISSING"
  | "INDEX_INCOMPATIBLE"
  | "INGEST"
  | "EMBEDDING_API"
  | "LLM_AUTH"
  | "LLM_RATE_LIMIT"
  | "LLM_BAD_REQUEST"
  /** The spending limit of this process is reached: nothing was sent. */
  | "LLM_BUDGET"
  | "LLM_UNAVAILABLE"
  | "LLM_API"
  | "LLM_REFUSAL"
  | "LLM_TRUNCATED"
  | "LLM_INVALID_OUTPUT"
  | "NOT_FOUND"
  /** A member of the organisation, but the role doesn't include this. */
  | "FORBIDDEN"
  | "CONFLICT"
  | "READ_ONLY"
  /** The organisation has used what it may: documents, storage, or this month's questions, extractions or spending. */
  | "LIMIT_REACHED"
  /** The scan found something in a file. */
  | "MALWARE"
  /** Files can't be scanned right now, so new ones are refused. */
  | "SCAN_UNAVAILABLE";

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.details = options?.details;
  }
}

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new AppError("LLM_API", message, { cause: err });
}
