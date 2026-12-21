import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config";
import { OllamaStructuredLlm, plainCharacters } from "../src/llm/ollama";
import { buildQaUserMessage, QA_MESSAGE_OPENING } from "../src/qa/prompt";

afterEach(() => vi.unstubAllGlobals());

const schema = z.object({ answer: z.string() });

describe("OllamaStructuredLlm", () => {
  it("puts back quotation marks written as character codes, unless the document has the code itself", () => {
    const quote = "Halden (&quot;Customer&quot;) &amp; Co";
    expect(plainCharacters({ a: [quote], n: 1, z: null }, 'Halden ("Customer") & Co')).toEqual({ a: ['Halden ("Customer") & Co'], n: 1, z: null });
    expect(plainCharacters("write &quot; here", "write &quot; here")).toBe("write &quot; here");
  });

  it("asks for part of a record without changing the prompt that states the whole one", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ model: "m", message: { role: "assistant", content: '{"answer":"x","more":"y"}' } }));
    });
    const llm = new OllamaStructuredLlm(loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local" }).llm);
    const whole = z.object({ answer: z.string(), more: z.string() });
    const messages = [{ role: "user" as const, content: "Doc" }];
    await llm.generate({ system: "Rules.", schema: whole, messages, purpose: "t" });
    await llm.generate({ system: "Rules.", schema, statedSchema: whole, messages, purpose: "t" });
    expect(bodies[1].messages[0]).toEqual(bodies[0].messages[0]);
    expect(Object.keys(bodies[1].format.properties)).toEqual(["answer"]);
  });

  it("prepares with exactly the beginning a real request has, and writes one token", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ model: "m", message: { role: "assistant", content: '{"answer":"x"}' } }));
    });
    const llm = new OllamaStructuredLlm(loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local" }).llm);
    const question = buildQaUserMessage("How many days?", [{ chunk: { id: "a.md#0", source: "a.md", section: null, text: "Ten days." }, score: 1 } as never]);
    await llm.prepare({ system: "Rules.", schema, messages: [{ role: "user", content: QA_MESSAGE_OPENING }] });
    await llm.generate({ system: "Rules.", schema, messages: [{ role: "user", content: question }], purpose: "t" });
    const [ready, real] = bodies;
    expect(ready.messages[0]).toEqual(real.messages[0]);
    expect(real.messages[1].content.startsWith(ready.messages[1].content)).toBe(true);
    // A different context size would make Ollama load the model again.
    expect(ready.options).toEqual({ ...real.options, num_predict: 1 });
    expect(real.options).toEqual({ temperature: 0, num_ctx: 8192 });
  });
});
