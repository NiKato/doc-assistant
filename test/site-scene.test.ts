import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module, shared with the browser bundle
import * as scene from "../scripts/site/scene-text.js";
// @ts-expect-error plain JavaScript module, shared with the browser bundle
import { at, trace } from "../scripts/site/route.js";
import { loadDocument } from "../src/ingest/loaders";
import { canonicalForMatch } from "../src/ingest/normalize";
import { sanitizeText } from "../src/ingest/sanitize";
import { loadAnswers, renderAsk } from "../scripts/site/ask";
import { renderDuties } from "../scripts/site/duties";

const docs = scene.DOCS as { file: string; path: string; body: [string, string][] }[];

/** The public page must not show anything the sample documents don't say. */
describe("scroll scene text", () => {
  it.each(docs.map((d) => [d.file, d] as const))("%s is copied word for word", async (_file, doc) => {
    const path = `data/docs/${doc.path}`;
    let source: string;
    if (/\.(pdf|docx)$/.test(path)) {
      const loaded = await loadDocument(path, doc.path);
      source = [loaded.title, ...loaded.sections.map((s) => `${s.heading ?? ""}\n${s.text}`)].join("\n");
    } else source = await readFile(path, "utf8");
    for (const [, text] of doc.body) expect(canonicalForMatch(source)).toContain(canonicalForMatch(text));
  });

  it("shows the paragraph the safety filter really removes", async () => {
    const result = sanitizeText(await readFile("data/docs/notes/vendor-faq.txt", "utf8"));
    expect(result.removed).toHaveLength(1);
    expect(result.text).not.toContain(scene.PLANTED);
  });

  it("matches the page, and the client copy is in step", async () => {
    const html = await readFile("site/index.html", "utf8");
    for (const text of [scene.QUESTION, scene.ANSWER, scene.QUOTE]) expect(html).toContain(text);
    expect(await readFile("client/katocode-case-study.html", "utf8")).toBe(html);
    expect(await readFile("client/js/scene.js", "utf8")).toBe(await readFile("site/js/scene.js", "utf8"));
    expect(await readFile("client/js/seal.js", "utf8")).toBe(await readFile("site/js/seal.js", "utf8"));
    expect(await readFile("client/js/route.js", "utf8")).toBe(await readFile("site/js/route.js", "utf8"));
  });
});

describe("the ball's route", () => {
  const points = trace([
    { x: 700, y: 600, r: 18 }, { x: 44, y: 1000, r: 14 }, { x: 44, y: 3000, r: 14 },
    { x: 530, y: 3200, r: 14, swell: 6 }, { x: 420, y: 3400, r: 18, side: true },
  ]) as { x: number; y: number; r: number; s: number }[];

  it("only ever goes down, in small steps, and ends beside the button", () => {
    for (let i = 1; i < points.length; i++) {
      expect(points[i]!.y).toBeGreaterThanOrEqual(points[i - 1]!.y);
      expect(points[i]!.s).toBeGreaterThan(points[i - 1]!.s);
      expect(points[i]!.s - points[i - 1]!.s).toBeLessThan(25);
    }
    expect(points.at(-1)).toMatchObject({ x: 420, y: 3400, r: 18 });
  });

  it("stays at its two ends when the page is scrolled past them", () => {
    expect(at(points, "y", -100)).toMatchObject({ x: 700, y: 600 });
    expect(at(points, "y", 9999)).toMatchObject({ x: 420, y: 3400 });
    expect(at(points, "y", 2000)).toMatchObject({ x: 44 });
  });
});

describe("obligations", () => {
  it("are in the page exactly as built; building fails if a sentence is not in its document", async () => {
    const duties = await renderDuties();
    expect(await readFile("site/index.html", "utf8")).toContain(duties);
    expect(duties.match(/scope="row"/g)).toHaveLength(4);
  });
});

describe("pick a question", () => {
  it("is in the page exactly as built; building fails if a quote is not in its document", async () => {
    expect(await readFile("site/index.html", "utf8")).toContain(await renderAsk());
  });

  it("uses questions from the test set, and shows a failure, a refusal and a clarifying question", async () => {
    const answers = await loadAnswers();
    const dataset = await readFile("evals/dataset.jsonl", "utf8");
    for (const a of answers) expect(dataset).toContain(JSON.stringify(a.question));
    expect(answers.filter((a) => !a.pass).map((a) => a.id)).toEqual(["qa-multi-travel"]);
    expect(new Set(answers.map((a) => a.detail.status))).toEqual(new Set(["answered", "insufficient_context", "needs_clarification"]));
  });

  // Test results are not committed, so this only runs where the accepted run is on disk.
  it.skipIf(!existsSync("evals/results/baseline-full.json"))("matches the accepted test run", async () => {
    const run = JSON.parse(await readFile("evals/results/baseline-full.json", "utf8")) as { results: { id: string }[] };
    for (const { question: _q, note: _n, ...saved } of await loadAnswers()) expect(run.results.find((r) => r.id === saved.id)).toMatchObject(saved);
  });
});
