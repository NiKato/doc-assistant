import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalHashEmbedder } from "../src/embeddings/local";
import { htmlToMarkdown, reflowPdfText } from "../src/ingest/binaryLoaders";
import { ingestDirectory } from "../src/ingest/ingest";
import { parseBinaryDocument } from "../src/ingest/loaders";
import { makeDocx, makePdf } from "./fixtures/docgen";

describe("PDF loader", () => {
  it("makes one section per page and uses the PDF title", async () => {
    const pdf = makePdf([["Intro line one.", "Still page one."], ["Page two text."]], "Device Policy");
    const doc = await parseBinaryDocument(pdf, "p.pdf", "pdf");
    expect(doc.title).toBe("Device Policy");
    expect(doc.sections).toEqual([
      { heading: "Page 1", text: "Intro line one.\n\nStill page one." },
      { heading: "Page 2", text: "Page two text." },
    ]);
  });

  it("reflows wrapped lines and rejoins hyphenated words", () => {
    expect(reflowPdfText("Laptops are refreshed every three\nyears and must keep encrypt-\nion on.\nAccessories\nMonitors are fine.")).toBe(
      "Laptops are refreshed every three years and must keep encryption on.\n\nAccessories\n\nMonitors are fine.",
    );
  });

  it("skips empty pages and falls back to the file name for the title", async () => {
    const doc = await parseBinaryDocument(makePdf([["Only text."], []]), "my-policy.pdf", "pdf");
    expect(doc.title).toBe("my policy");
    expect(doc.sections.map((s) => s.heading)).toEqual(["Page 1"]);
  });

  it("rejects a PDF with no text layer (scanned) with a clear message", async () => {
    await expect(parseBinaryDocument(makePdf([[], []]), "scan.pdf", "pdf")).rejects.toMatchObject({
      code: "INGEST",
      message: expect.stringMatching(/no extractable text.*OCR/),
    });
  });

  it("rejects a corrupt PDF", async () => {
    await expect(parseBinaryDocument(Buffer.from("not a pdf"), "bad.pdf", "pdf")).rejects.toMatchObject({ code: "INGEST" });
  });
});

describe("DOCX loader", () => {
  it("turns Word headings into section paths, like Markdown", async () => {
    const docx = makeDocx([
      { heading: 1, text: "Guide" },
      { text: "Intro." },
      { heading: 2, text: "Security" },
      { heading: 3, text: "2FA" },
      { text: "Enable it within 24 hours & keep <codes> safe." },
      { bullet: "Use the password manager." },
    ]);
    const doc = await parseBinaryDocument(docx, "g.docx", "docx");
    expect(doc.type).toBe("docx");
    expect(doc.title).toBe("Guide");
    expect(doc.sections).toEqual([
      { heading: null, text: "Intro." },
      { heading: "Security > 2FA", text: "Enable it within 24 hours & keep <codes> safe.\n\n- Use the password manager." },
    ]);
  });

  it("rejects a file that isn't a valid .docx", async () => {
    await expect(parseBinaryDocument(Buffer.from("plain text"), "x.docx", "docx")).rejects.toMatchObject({ code: "INGEST" });
  });

  it("htmlToMarkdown handles lists, tables and entities", () => {
    expect(htmlToMarkdown("<h2>T</h2><ul><li>a</li><li>b &amp; c</li></ul><table><tr><td>x</td><td>1</td></tr></table>")).toBe(
      "\n\n## T\n\n\n- a\n- b & c\n\nx | 1 | \n\n\n",
    );
  });
});

describe("ingestDirectory with mixed formats", () => {
  it("indexes PDF and Word files alongside text, and reports a scanned PDF without failing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-mixed-"));
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "a.md"), "# A\n\nMarkdown text.");
    await writeFile(join(dir, "sub", "b.pdf"), makePdf([["PDF text about laptops."]]));
    await writeFile(join(dir, "c.docx"), makeDocx([{ heading: 1, text: "C" }, { text: "Word text." }]));
    await writeFile(join(dir, "scan.pdf"), makePdf([[]]));

    const report = await ingestDirectory(dir, new LocalHashEmbedder(), { maxChars: 500, overlapChars: 50 });
    expect(report.documents).toBe(3);
    expect(report.failures).toEqual([{ source: "scan.pdf", error: expect.stringMatching(/scanned PDF/), wasIndexed: false }]);
    const sources = report.store.search((await new LocalHashEmbedder().embed(["laptops"])).vectors[0]!, 5).map((h) => h.chunk.source);
    expect(sources[0]).toBe("sub/b.pdf");
  });
});
