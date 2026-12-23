import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import type { AppConfig, Pricing } from "../config";
import { AppError } from "../errors";
import { estimateCostUsd } from "../observability/cost";
import type { StructuredLlm, StructuredRequest, StructuredResponse } from "./structuredLlm";

/**
 * Anthropic adapter using structured outputs (`output_config.format`): the reply follows the JSON schema
 * derived from the Zod schema, and is checked against the Zod schema here.
 *
 * - Transient failures (429, 5xx, timeouts) are retried by the SDK (maxRetries).
 * - The stop reason is read before the JSON. A reply that was cut off, refused or doesn't match the schema
 *   is billed all the same, so each of those errors carries its usage. (The SDK's parse() throws on cut-off
 *   JSON without saying why it stopped, so it isn't used.)
 * - Refusals: with fallbacks enabled the API re-runs a declined request on a fallback
 *   model inside the same call (beta). A final `refusal` surfaces as LLM_REFUSAL.
 * - Thinking is adaptive by default on this model family; `effort` controls depth/cost.
 * - With a spending limit, nothing is sent once the replies so far have cost that much.
 */
export class AnthropicStructuredLlm implements StructuredLlm {
  private readonly client: Anthropic;
  readonly model: string;
  private spentUsd = 0;

  constructor(
    private readonly cfg: AppConfig["llm"],
    private readonly pricing?: Pricing,
  ) {
    if (!cfg.model) throw new AppError("CONFIG", "ANTHROPIC_MODEL is not set.");
    if (cfg.spendLimitUsd !== undefined && !pricing) {
      throw new AppError("CONFIG", "ANTHROPIC_SPEND_LIMIT_USD needs PRICE_INPUT_PER_MTOK and PRICE_OUTPUT_PER_MTOK.");
    }
    this.model = cfg.model;
    // Credentials resolve from ANTHROPIC_API_KEY or an `ant auth login` profile.
    this.client = new Anthropic({ timeout: cfg.timeoutMs, maxRetries: cfg.maxRetries });
  }

  async generate<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    const limit = this.cfg.spendLimitUsd;
    if (limit !== undefined && this.spentUsd >= limit) {
      throw new AppError("LLM_BUDGET", `Spending limit reached: about $${this.spentUsd.toFixed(2)} of $${limit.toFixed(2)}. Nothing more was sent.`);
    }
    const format = betaZodOutputFormat(req.schema);
    let response;
    try {
      response = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: this.cfg.maxTokens,
        system: req.system,
        messages: req.messages,
        output_config: { effort: this.cfg.effort, format: { type: format.type, schema: format.schema } },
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
    this.spentUsd += estimateCostUsd(usage, 0, this.pricing) ?? 0;

    if (response.stop_reason === "refusal") {
      throw new AppError("LLM_REFUSAL", "The model declined this request.", {
        details: { category: response.stop_details?.category ?? null, usage },
      });
    }
    if (response.stop_reason === "max_tokens") {
      throw new AppError("LLM_TRUNCATED", "Output hit max_tokens before the JSON was complete.", { details: { usage } });
    }
    // The last text block: after a fallback, an earlier one can hold the declined model's unfinished reply.
    const rawText = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).at(-1) ?? "";
    // Any other stop reason (e.g. schema_enforcement_failed) can come with JSON that parses but is incomplete.
    const parsed = response.stop_reason === "end_turn" ? parseJson(req.schema, rawText) : undefined;
    if (!parsed) {
      throw new AppError("LLM_INVALID_OUTPUT", `Model output did not match the schema (stop reason: ${response.stop_reason}).`, {
        details: { usage, rawText: rawText.slice(0, 2000) },
      });
    }

    const servedByFallback = (response.usage.iterations ?? []).some((it) => it.type === "fallback_message");
    return { data: parsed.data, rawText, usage, model: response.model, servedByFallback };
  }
}

function parseJson<S extends z.ZodType>(schema: S, text: string): { data: z.infer<S> } | undefined {
  try {
    const result = schema.safeParse(JSON.parse(text));
    return result.success ? { data: result.data } : undefined;
  } catch {
    return undefined;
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
