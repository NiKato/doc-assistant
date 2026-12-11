import { describe, expect, it } from "vitest";
import { chunkDocument } from "../src/ingest/chunker";
import { parseCsv, parseDocument } from "../src/ingest/loaders";
import { canonicalForMatch, normalizeText } from "../src/ingest/normalize";
import { SAMPLE_MD } from "./helpers";

describe("normalizeText", () => {
  it("normalizes line endings, zero-width chars and whitespace runs", () => {
    expect(normalizeText("a​ b\r\n\r\n\r\n\r\nc  d  ")).toBe("a b\n\nc d");
  });
  it("canonicalForMatch ignores case, smart quotes and emphasis", () => {
    expect(canonicalForMatch("It’s **22 Days**")).toBe("it's 22 days");
  });
});

describe("markdown loader", () => {
  it("uses H1 as title and nested headings as section paths", () => {
    const doc = parseDocument("# Handbook\nintro\n## Leave\n### Parental\ntext\n```\n# not a heading\n```", "h.md", "markdown");
    expect(doc.title).toBe("Handbook");
    expect(doc.sections.map((s) => s.heading)).toEqual([null, "Leave > Parental"]);
    expect(doc.sections[1]!.text).toContain("# not a heading");
  });
});

describe("csv loader", () => {
  it("handles quoted fields with commas, escaped quotes and newlines", () => {
    expect(parseCsv('a,b\n"x, y","he said ""hi"""\n"multi\nline",z\n')).toEqual([
      ["a", "b"],
      ["x, y", 'he said "hi"'],
      ["multi\nline", "z"],
    ]);
  });
  it("turns each row into a section labelled by its first column", () => {
    const doc = parseDocument("office,headcount\nBerlin,214\n", "o.csv", "csv");
    expect(doc.sections).toEqual([{ heading: "office: Berlin", text: "office: Berlin\nheadcount: 214" }]);
  });
});

describe("json loader", () => {
  it("makes one section per record in arrays of objects", () => {
    const doc = parseDocument(JSON.stringify({ title: "Benefits", plans: [{ name: "Plus", deductible: 400 }, { name: "Std", deductible: 1500 }] }), "b.json", "json");
    expect(doc.title).toBe("Benefits");
    expect(doc.sections.map((s) => s.heading)).toEqual(["plans > Plus", "plans > Std"]);
    expect(doc.sections[0]!.text).toContain("deductible: 400");
  });
  it("rejects invalid JSON with an INGEST error", () => {
    expect(() => parseDocument("{nope", "x.json", "json")).toThrowError(/Invalid JSON/);
  });
});

describe("chunker", () => {
  it("keeps chunk metadata and never crosses section boundaries", () => {
    const chunks = chunkDocument(parseDocument(SAMPLE_MD, "t.md", "markdown"), { maxChars: 500, overlapChars: 50 });
    expect(chunks.map((c) => [c.id, c.section])).toEqual([
      ["t.md#0", "Vacation"],
      ["t.md#1", "Parental leave"],
    ]);
  });

  it("respects maxChars and overlaps adjacent chunks", () => {
    const sentences = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} has some words in it.`);
    const doc = { source: "s.txt", type: "text" as const, title: "s", sections: [{ heading: null, text: sentences.join(" ") }] };
    const chunks = chunkDocument(doc, { maxChars: 200, overlapChars: 60 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(200);
    // last sentence of chunk N reappears at the start of chunk N+1
    const lastOfFirst = chunks[0]!.text.split("\n\n").at(-1)!;
    expect(chunks[1]!.text.startsWith(lastOfFirst)).toBe(true);
    // nothing lost
    for (const s of sentences) expect(chunks.some((c) => c.text.includes(s))).toBe(true);
  });
});
