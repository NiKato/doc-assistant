import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config";
import { extract } from "../src/extraction/extract";
import { extractionSpecs } from "../src/extraction/schemas";
import { AnthropicStructuredLlm } from "../src/llm/anthropic";
import { MemoryTraceSink, Trace } from "../src/observability/trace";

// A stand-in for the Claude API on this machine: no test here can reach the real one.
let server: Server;
let replies: { status?: number; body: Record<string, unknown> }[] = [];
let sent: { headers: Record<string, unknown>; body: Record<string, any> }[] = [];

const reply = (text: string, stop_reason = "end_turn", more: Record<string, unknown> = {}) => ({
  body: {
    id: "msg_1", type: "message", role: "assistant", model: "test-model", stop_reason, stop_sequence: null, stop_details: null,
    content: [{ type: "thinking", thinking: "", signature: "s" }, ...(text ? [{ type: "text", text, citations: null }] : [])],
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    ...more,
  },
});

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      sent.push({ headers: req.headers, body: JSON.parse(raw) });
      const r = replies.shift() ?? { status: 500, body: {} };
      res.writeHead(r.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
afterAll(() => new Promise((done) => server.close(done)));
beforeEach(() => {
  replies = [];
  sent = [];
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
});
afterEach(() => vi.unstubAllEnvs());

const schema = z.object({ answer: z.string() });
const request = { purpose: "test", system: "s", messages: [{ role: "user" as const, content: "q" }], schema };
const llm = (env: Record<string, string> = {}) => {
  const c = loadConfig({
    LLM_PROVIDER: "anthropic", ANTHROPIC_MODEL: "test-model", ANTHROPIC_MAX_RETRIES: "1", EMBEDDING_PROVIDER: "local",
    PRICE_INPUT_PER_MTOK: "4", PRICE_OUTPUT_PER_MTOK: "20", ...env,
  });
  return new AnthropicStructuredLlm(c.llm, c.pricing);
};

describe("AnthropicStructuredLlm", () => {
  it("asks for JSON in the schema's shape and returns it with its usage", async () => {
    replies = [reply('{"answer":"25 days"}')];
    const r = await llm().generate(request);
    expect(r).toMatchObject({ data: { answer: "25 days" }, usage: { inputTokens: 1000, outputTokens: 100 }, servedByFallback: false });
    expect(sent[0]!.body).toMatchObject({ model: "test-model", fallbacks: "default", output_config: { effort: "medium", format: { type: "json_schema" } } });
    expect(sent[0]!.body["output_config"].format.schema.required).toEqual(["answer"]);
    expect(sent[0]!.headers["anthropic-beta"]).toContain("server-side-fallback");
  });

  it("leaves the fallback out when it's off, for models without one", async () => {
    replies = [reply('{"answer":"x"}')];
    await llm({ ANTHROPIC_FALLBACKS: "off" }).generate(request);
    expect(sent[0]!.body).not.toHaveProperty("fallbacks");
  });

  it("names why a reply can't be used, and keeps its usage because it is billed", async () => {
    const cases = [
      [reply('{"answer":"25 da', "max_tokens"), "LLM_TRUNCATED"],
      [reply("I can't help", "refusal", { stop_details: { type: "refusal", category: null, explanation: null } }), "LLM_REFUSAL"],
      [reply('{"answer":"25 da', "schema_enforcement_failed"), "LLM_INVALID_OUTPUT"],
      [reply('{"answer":"complete by chance"}', "schema_enforcement_failed"), "LLM_INVALID_OUTPUT"],
      [reply("", "schema_enforcement_failed"), "LLM_INVALID_OUTPUT"],
      [reply('{"other":1}'), "LLM_INVALID_OUTPUT"],
    ] as const;
    for (const [r, code] of cases) {
      replies = [r];
      await expect(llm().generate(request)).rejects.toMatchObject({ code, details: { usage: { inputTokens: 1000, outputTokens: 100 } } });
    }
  });

  it("reads the reply after a fallback, not the declined model's unfinished one", async () => {
    const content = [{ type: "text", text: '{"answer":"unfin' }, { type: "fallback", from: { model: "a" }, to: { model: "b" } }, { type: "text", text: '{"answer":"done"}' }];
    const usage = { input_tokens: 1, output_tokens: 1, iterations: [{ type: "message" }, { type: "fallback_message" }] };
    replies = [reply("", "end_turn", { content, usage })];
    expect(await llm().generate(request)).toMatchObject({ data: { answer: "done" }, servedByFallback: true });
  });

  it("tells a missing sign-in and an empty balance from passing trouble", async () => {
    const error = (status: number, message: string) => ({ status, body: { type: "error", error: { type: "e", message } } });
    replies = [error(401, "invalid x-api-key")];
    await expect(llm().generate(request)).rejects.toMatchObject({ code: "LLM_AUTH" });
    replies = [error(400, "Your credit balance is too low")];
    await expect(llm().generate(request)).rejects.toMatchObject({ code: "LLM_BAD_REQUEST", message: expect.stringContaining("credit balance") });
    replies = [error(529, "Overloaded"), reply('{"answer":"second try"}')];
    expect((await llm().generate(request)).data).toEqual({ answer: "second try" });
  });

  it("sends nothing more once the spending limit is reached, counting unusable replies too", async () => {
    // Each reply costs 1000 × $4/M + 100 × $20/M = $0.006.
    const limited = llm({ ANTHROPIC_SPEND_LIMIT_USD: "0.01" });
    replies = [reply('{"answer":"1"}'), reply('{"answer":"cut', "max_tokens"), reply('{"answer":"3"}')];
    await limited.generate(request);
    await expect(limited.generate(request)).rejects.toMatchObject({ code: "LLM_TRUNCATED" });
    await expect(limited.generate(request)).rejects.toMatchObject({ code: "LLM_BUDGET" });
    expect(sent).toHaveLength(2);
    expect(() => llm({ ANTHROPIC_SPEND_LIMIT_USD: "1", PRICE_OUTPUT_PER_MTOK: "" })).toThrow(/PRICE_/);
  });

  it("lets an extraction try again after a reply that doesn't match, and counts both", async () => {
    replies = [reply('{"policy_name":', "schema_enforcement_failed"), reply("{}", "schema_enforcement_failed")];
    const sink = new MemoryTraceSink();
    const r = await extract(extractionSpecs.policy as never, "Travel policy", llm(), new Trace("extract", sink, undefined), 2);
    expect(r).toMatchObject({ status: "error", code: "LLM_INVALID_OUTPUT", attempts: 2 });
    expect(sink.records[0]).toMatchObject({ llmCalls: 2, usage: { inputTokens: 2000, outputTokens: 200 } });
  });
});
