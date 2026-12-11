import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import { OllamaEmbedder } from "../src/embeddings/ollama";
import { createEmbedder } from "../src/service";

const opts = { host: "http://ollama.test", model: "embed-model", timeoutMs: 1000 };

function mockFetch(handler: (body: { model: string; input: string[] }) => Response | Promise<Response>) {
  const calls: { url: string; body: { model: string; input: string[]; truncate: boolean } }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    return handler(body);
  });
  return calls;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

describe("OllamaEmbedder", () => {
  it("calls /api/embed, normalizes vectors and counts tokens", async () => {
    const calls = mockFetch(({ input }) => json({ embeddings: input.map(() => [3, 4]), prompt_eval_count: 7 }));
    const res = await new OllamaEmbedder(opts).embed(["a", "b"], "document");
    expect(calls[0]!.url).toBe("http://ollama.test/api/embed");
    expect(calls[0]!.body).toEqual({ model: "embed-model", input: ["a", "b"], truncate: true });
    expect(res.vectors).toEqual([
      [0.6, 0.8],
      [0.6, 0.8],
    ]);
    expect(res.tokens).toBe(7);
  });

  it("applies query and document prefixes, and they change the id", async () => {
    const calls = mockFetch(({ input }) => json({ embeddings: input.map(() => [1, 0]) }));
    const e = new OllamaEmbedder({ ...opts, queryPrefix: "search_query: ", documentPrefix: "search_document: " });
    await e.embed(["q"], "query");
    await e.embed(["d"], "document");
    expect(calls.map((c) => c.body.input[0])).toEqual(["search_query: q", "search_document: d"]);
    expect(e.id).toMatch(/^ollama:embed-model#[0-9a-f]{8}$/);
    expect(new OllamaEmbedder(opts).id).toBe("ollama:embed-model");
  });

  it("batches large inputs and keeps order", async () => {
    const calls = mockFetch(({ input }) => json({ embeddings: input.map((t) => [Number(t), 1]) }));
    const texts = Array.from({ length: 70 }, (_, i) => String(i + 1));
    const res = await new OllamaEmbedder(opts).embed(texts, "document");
    expect(calls.map((c) => c.body.input.length)).toEqual([32, 32, 6]);
    expect(res.vectors).toHaveLength(70);
    expect(res.vectors[69]![0]).toBeGreaterThan(res.vectors[0]![0]!);
  });

  it("tells you to pull a missing model", async () => {
    mockFetch(() => json({ error: 'model "embed-model" not found, try pulling it first' }, 404));
    await expect(new OllamaEmbedder(opts).embed(["a"], "query")).rejects.toMatchObject({
      code: "EMBEDDING_API",
      message: expect.stringContaining("ollama pull embed-model"),
    });
  });

  it("reports an unreachable server", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(new OllamaEmbedder(opts).embed(["a"], "query")).rejects.toMatchObject({
      code: "EMBEDDING_API",
      message: expect.stringContaining("Cannot reach Ollama"),
    });
  });

  it("fails on a wrong count or a changed vector size", async () => {
    mockFetch(() => json({ embeddings: [[1, 0]] }));
    await expect(new OllamaEmbedder(opts).embed(["a", "b"], "document")).rejects.toThrow(/1 embeddings for 2/);

    let size = 2;
    mockFetch(({ input }) => json({ embeddings: input.map(() => Array(size).fill(1)) }));
    const e = new OllamaEmbedder(opts);
    await e.embed(["a"], "document");
    size = 3;
    await expect(e.embed(["b"], "document")).rejects.toThrow(/size changed from 2 to 3/);
  });
});

describe("config", () => {
  it("builds an Ollama embedder from env", () => {
    const cfg = loadConfig({
      LLM_PROVIDER: "ollama",
      OLLAMA_MODEL: "m",
      EMBEDDING_PROVIDER: "ollama",
      OLLAMA_EMBED_MODEL: "bge-m3",
      OLLAMA_HOST: "http://box:11434/",
    });
    expect(cfg.embeddings).toMatchObject({ provider: "ollama", model: "bge-m3", host: "http://box:11434" });
    expect(createEmbedder(cfg.embeddings).id).toBe("ollama:bge-m3");
  });

  it("requires OLLAMA_EMBED_MODEL", () => {
    expect(() => loadConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "ollama" })).toThrow(
      /OLLAMA_EMBED_MODEL/,
    );
  });
});
