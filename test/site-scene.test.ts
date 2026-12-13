import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module, shared with the browser bundle
import * as scene from "../scripts/site/scene-text.js";
import { loadDocument } from "../src/ingest/loaders";
import { canonicalForMatch } from "../src/ingest/normalize";
import { sanitizeText } from "../src/ingest/sanitize";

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
  });
});
