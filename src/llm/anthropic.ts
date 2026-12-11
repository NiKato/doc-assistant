import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import type { AppConfig } from "../config";
import { AppError } from "../errors";
import type { StructuredLlm, StructuredRequest, StructuredResponse } from "./structuredLlm";

/**
 * Anthropic adapter using structured outputs (`output_config.format`), so the response
 * is constrained to the JSON schema derived from the Zod schema and parsed for us.
 *
 * - Transient failures (429, 5xx, timeouts) are retried by the SDK (maxRetries).
 * - Refusals: with fallbacks enabled the API re-runs a declined request on a fallback
 *   model inside the same call (beta). A final `refusal` surfaces as LLM_REFUSAL.
 * - Thinking is adaptive by default on this model family; `effort` controls depth/cost.
 */
export class AnthropicStructuredLlm implements StructuredLlm {
  private readonly client: Anthropic;
  readonly model: string;

  constructor(private readonly cfg: AppConfig["llm"]) {
    if (!cfg.model) throw new AppError("CONFIG", "ANTHROPIC_MODEL is not set.");
    this.model = cfg.model;
    // Credentials resolve from ANTHROPIC_API_KEY or an `ant auth login` profile.
    this.client = new Anthropic({ timeout: cfg.timeoutMs, maxRetries: cfg.maxRetries });
  }

  async generate<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    let response;
    try {
      response = await this.client.beta.messages.parse({
        model: this.model,
        max_tokens: this.cfg.maxTokens,
        system: req.system,
        messages: req.messages,
        output_config: { effort: this.cfg.effort, format: betaZodOutputFormat(req.schema) },
        ...(this.cfg.fallbacks
          ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
          : {}),
      });
    } catch (err) {
      throw mapApiError(err);
    }

    const usage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
    };
    const rawText = response.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("");

    if (response.stop_reason === "refusal") {
      throw new AppError("LLM_REFUSAL", "The model declined this request.", {
        details: { category: response.stop_details?.category ?? null, usage },
      });
    }
    if (response.stop_reason === "max_tokens") {
      throw new AppError("LLM_TRUNCATED", "Output hit max_tokens before the JSON was complete.", { details: { usage } });
    }
    if (response.parsed_output === null || response.parsed_output === undefined) {
      throw new AppError("LLM_INVALID_OUTPUT", "Model output did not match the schema.", {
        details: { usage, rawText: rawText.slice(0, 2000) },
      });
    }

    const servedByFallback = (response.usage.iterations ?? []).some((it) => it.type === "fallback_message");
    return { data: response.parsed_output as z.infer<S>, rawText, usage, model: response.model, servedByFallback };
  }
}

function mapApiError(err: unknown): AppError {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new AppError("LLM_AUTH", "Anthropic authentication failed. Run `ant auth login` or set ANTHROPIC_API_KEY.", {
      cause: err,
    });
  }
  if (err instanceof Anthropic.BadRequestError) {
    // Every identical request will fail the same way (e.g. no credit balance, invalid parameter).
    return new AppError("LLM_BAD_REQUEST", `Anthropic rejected the request: ${err.message}`, { cause: err, details: { status: 400 } });
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new AppError("LLM_RATE_LIMIT", "Rate limited by the Anthropic API (after SDK retries).", { cause: err });
  }
  if (err instanceof Anthropic.APIError) {
    return new AppError("LLM_API", `Anthropic API error${err.status ? ` ${err.status}` : ""}: ${err.message}`, {
      cause: err,
      details: { status: err.status },
    });
  }
  return new AppError("LLM_API", err instanceof Error ? err.message : String(err), { cause: err });
}
