import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

describe("loadConfig", () => {
  it("applies defaults with the local embedder", () => {
    const c = loadConfig({ EMBEDDING_PROVIDER: "local" });
    expect(c.embeddings.provider).toBe("local");
    expect(c.retrieval).toEqual({ topK: 5, minScore: undefined });
    expect(c.llm.model).toBeUndefined();
  });
  it("fails fast on missing Voyage credentials and bad numbers", () => {
    expect(() => loadConfig({ EMBEDDING_PROVIDER: "voyage" })).toThrowError(/VOYAGE_API_KEY/);
    expect(() => loadConfig({ EMBEDDING_PROVIDER: "local", RETRIEVAL_TOP_K: "abc" })).toThrowError(/RETRIEVAL_TOP_K/);
    expect(() => loadConfig({ EMBEDDING_PROVIDER: "local", CHUNK_MAX_CHARS: "100", CHUNK_OVERLAP_CHARS: "100" })).toThrowError(/OVERLAP/);
  });
});
