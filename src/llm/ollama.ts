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

/** Small models follow the format far better when the schema is also stated in the prompt. */
const systemPrompt = (system: string, jsonSchema: unknown) =>
  `${system}\n\nRespond with a single JSON object that matches this JSON Schema:\n${JSON.stringify(jsonSchema)}`;

const ENTITIES: Record<string, string> = { "&quot;": '"', "&apos;": "'", "&#39;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " ", "&amp;": "&" };

/**
 * Inside JSON, a local model may write a quotation mark as "&quot;": ("Customer") comes back as (&quot;Customer&quot;),
 * and a correct quote no longer matches its document. Put the character back, unless the text it was given really
 * contains that code.
 */
export function plainCharacters(value: unknown, given: string): unknown {
  if (typeof value === "string") return value.replace(/&(?:quot|apos|#39|lt|gt|nbsp|amp);/g, (e) => (given.includes(e) ? e : ENTITIES[e]!));
  if (Array.isArray(value)) return value.map((v) => plainCharacters(v, given));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainCharacters(v, given)]));
  return value;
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
    const data = await this.chat({ format: jsonSchema, messages: [{ role: "system", content: systemPrompt(req.system, req.statedSchema ? z.toJSONSchema(req.statedSchema) : jsonSchema) }, ...req.messages] });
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
    const parsed = req.schema.safeParse(plainCharacters(json, req.messages.map((m) => m.content).join("\n")));
    if (!parsed.success) {
      throw new AppError("LLM_INVALID_OUTPUT", `Ollama output failed schema validation: ${parsed.error.message.slice(0, 300)}`, {
        details: { usage, rawText: rawText.slice(0, 2000) },
      });
    }
    return { data: parsed.data as z.infer<S>, rawText, usage, model: data.model, servedByFallback: false };
  }

  /**
   * One output token for the same system prompt and opening words. Ollama then has the model in memory and
   * keeps what it has read, so the next request with this beginning only reads its own part.
   */
  async prepare(req: Omit<StructuredRequest<z.ZodType>, "purpose">): Promise<void> {
    await this.chat({ messages: [{ role: "system", content: systemPrompt(req.system, z.toJSONSchema(req.schema)) }, ...req.messages] }, { num_predict: 1 });
  }

  private async chat(body: { format?: unknown; messages: { role: string; content: string }[] }, options: Record<string, number> = {}): Promise<OllamaChatResponse> {
    let res: Response;
    try {
      res = await fetch(`${this.cfg.ollama.host}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          stream: false,
          ...body,
          options: { temperature: 0, num_ctx: this.cfg.ollama.numCtx, ...options },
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
      const text = await res.text();
      if (res.status === 404) {
        throw new AppError("LLM_UNAVAILABLE", `Ollama model "${this.model}" is not installed. Run: ollama pull ${this.model}`);
      }
      throw new AppError("LLM_API", `Ollama HTTP ${res.status}: ${text.slice(0, 300)}`, { details: { status: res.status } });
    }

    return (await res.json()) as OllamaChatResponse;
  }
}
