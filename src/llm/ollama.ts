import { z } from "zod";
import type { AppConfig } from "../config";
import { AppError } from "../errors";
import type { StructuredLlm, StructuredRequest, StructuredResponse } from "./structuredLlm";

interface OllamaChatResponse {
  model: string;
  message: { role: string; content: string };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/**
 * Local open-weight model via Ollama's /api/chat. `format` takes a JSON Schema, so
 * output is constrained like the Anthropic adapter — but we still validate with Zod,
 * because smaller models more often produce schema-valid-but-wrong output.
 *
 * Differences from the hosted adapter worth knowing:
 * - Context is limited by num_ctx; Ollama silently truncates beyond it, so we set it explicitly.
 * - No server-side retries/fallbacks: a malformed output surfaces as LLM_INVALID_OUTPUT
 *   and the extraction loop's own retry handles it.
 */
export class OllamaStructuredLlm implements StructuredLlm {
  readonly model: string;

  constructor(private readonly cfg: AppConfig["llm"]) {
    if (!cfg.model) throw new AppError("CONFIG", "OLLAMA_MODEL is not set (e.g. OLLAMA_MODEL=qwen2.5:7b).");
    this.model = cfg.model;
  }

  async generate<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    const jsonSchema = z.toJSONSchema(req.schema);
    // Small models follow the format far better when the schema is also stated in the prompt.
    const system = `${req.system}\n\nRespond with a single JSON object that matches this JSON Schema:\n${JSON.stringify(jsonSchema)}`;

    let res: Response;
    try {
      res = await fetch(`${this.cfg.ollama.host}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          stream: false,
          format: jsonSchema,
          messages: [{ role: "system", content: system }, ...req.messages],
          options: { temperature: 0, num_ctx: this.cfg.ollama.numCtx },
        }),
        signal: AbortSignal.timeout(this.cfg.ollama.timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      throw new AppError(
        timedOut ? "LLM_API" : "LLM_UNAVAILABLE",
        timedOut
          ? `Ollama did not respond within ${this.cfg.ollama.timeoutMs} ms.`
          : `Cannot reach Ollama at ${this.cfg.ollama.host}. Is the Ollama app running?`,
        { cause: err },
      );
    }

    if (!res.ok) {
      const body = await res.text();
      if (res.status === 404) {
        throw new AppError("LLM_UNAVAILABLE", `Ollama model "${this.model}" is not installed. Run: ollama pull ${this.model}`);
      }
      throw new AppError("LLM_API", `Ollama HTTP ${res.status}: ${body.slice(0, 300)}`, { details: { status: res.status } });
    }

    const data = (await res.json()) as OllamaChatResponse;
    const usage = {
      inputTokens: data.prompt_eval_count ?? 0,
      outputTokens: data.eval_count ?? 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const rawText = data.message.content;

    if (data.done_reason === "length") {
      throw new AppError("LLM_TRUNCATED", "Ollama output hit the length limit before the JSON was complete.", { details: { usage } });
    }
    let json: unknown;
    try {
      json = JSON.parse(rawText);
    } catch {
      throw new AppError("LLM_INVALID_OUTPUT", "Ollama returned invalid JSON.", { details: { usage, rawText: rawText.slice(0, 2000) } });
    }
    const parsed = req.schema.safeParse(json);
    if (!parsed.success) {
      throw new AppError("LLM_INVALID_OUTPUT", `Ollama output failed schema validation: ${parsed.error.message.slice(0, 300)}`, {
        details: { usage, rawText: rawText.slice(0, 2000) },
      });
    }
    return { data: parsed.data as z.infer<S>, rawText, usage, model: data.model, servedByFallback: false };
  }
}
