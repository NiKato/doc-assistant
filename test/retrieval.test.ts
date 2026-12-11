import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalHashEmbedder } from "../src/embeddings/local";
import { JsonVectorStore } from "../src/store/vectorStore";
import { buildRetriever } from "./helpers";

describe("local embedder", () => {
  it("is deterministic and unit-length", async () => {
    const e = new LocalHashEmbedder();
    const [a, b] = (await e.embed(["paid vacation days", "paid vacation days"])).vectors;
    expect(a).toEqual(b);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 6);
  });
});

describe("retriever", () => {
  it("ranks the relevant chunk first and passes the gate", async () => {
    const { retriever } = await buildRetriever();
    const r = await retriever.retrieve("How many weeks of parental leave?");
    expect(r.hits[0]!.chunk.section).toBe("Parental leave");
    expect(r.sufficient).toBe(true);
  });
  it("fails the gate for unrelated questions", async () => {
    const { retriever } = await buildRetriever();
    const r = await retriever.retrieve("sourdough bread recipe");
    expect(r.sufficient).toBe(false);
  });
});

describe("JsonVectorStore", () => {
  it("round-trips to disk and refuses a different embedder", async () => {
    const { store, embedder } = await buildRetriever();
    const path = join(await mkdtemp(join(tmpdir(), "kb-")), "index.json");
    await store.save(path);
    const loaded = await JsonVectorStore.load(path, embedder.id);
    expect(loaded.size).toBe(store.size);
    await expect(JsonVectorStore.load(path, "voyage:other")).rejects.toMatchObject({ code: "INDEX_INCOMPATIBLE" });
  });
  it("reports a missing index clearly", async () => {
    await expect(JsonVectorStore.load("/nonexistent/index.json", "x")).rejects.toMatchObject({ code: "INDEX_MISSING" });
  });
});
