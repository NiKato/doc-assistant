import { describe, expect, it } from "vitest";
import { chunkDocument, listItems } from "../src/ingest/chunker";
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

  it("adds a passage per item for a long list, and keeps the whole list", () => {
    const steps = [
      "1. Discovery. You share a representative set of documents and the questions your team really asks.",
      "2. Agree the bar. Together we turn those questions into a test set and agree the pass rate.",
      "3. Build and tune. We load your documents, add the extraction fields you need,",
      "   and improve the system against your test set.",
      "4. Report and decide. You get a working demo and a quality report: pass rate, speed and cost per question.",
    ];
    const md = `# Pilot\n## Steps\n${steps.join("\n")}\n## Contact\nEmail us.`;
    const chunks = chunkDocument(parseDocument(md, "p.md", "markdown"), { maxChars: 1200, overlapChars: 150 });
    const inSteps = chunks.filter((c) => c.section === "Steps").map((c) => c.text);
    expect(inSteps).toHaveLength(5);
    expect(inSteps[0]).toContain("1. Discovery");
    expect(inSteps[0]).toContain("4. Report and decide");
    // A wrapped item stays one item, and every item is text from the section, so quotes from it still verify.
    expect(inSteps[3]).toBe("3. Build and tune. We load your documents, add the extraction fields you need, and improve the system against your test set.");
    expect(inSteps[4]).toBe(steps[4]);
    expect(chunks.at(-1)!.section).toBe("Contact");
    expect(new Set(chunks.map((c) => c.id)).size).toBe(chunks.length);
  });

  it("leaves short lists and plain text as they were", () => {
    expect(listItems("- Logo as an SVG file\n- Brand colours and fonts\n- Photos")).toEqual([]);
    expect(listItems("1. One\n2. Two")).toEqual([]);
    expect(listItems("Plain text with no list. ".repeat(40))).toEqual([]);
    // Items separated by blank lines are still one list; a paragraph after it ends the list.
    const long = ["1. " + "a".repeat(140), "2. " + "b".repeat(140), "3. " + "c".repeat(140)];
    expect(listItems(long.join("\n\n") + "\n\nAfterwards.")).toEqual(long);
  });
});
