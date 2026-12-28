import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { checkContent } from "../src/ingest/fileCheck";
import { IsolatedParser } from "../src/ingest/isolated";
import { parseDocumentBytes } from "../src/ingest/loaders";
import { makeDocx, makePdf } from "./fixtures/docgen";

/** A zip with one packed entry, which may state any size about itself. */
function zip(name: string, content: Buffer, stated = content.length): Buffer {
  const packed = deflateRawSync(content);
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(stated, 22);
  local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(stated, 24);
  central.writeUInt16LE(n.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + n.length, 12);
  end.writeUInt32LE(local.length + n.length + packed.length, 16);
  return Buffer.concat([local, n, packed, central, n, end]);
}

describe("a file must be what its name says", () => {
  it("accepts real files and refuses renamed ones", () => {
    const [pdf, docx] = [makePdf([["Text."]]), makeDocx([{ text: "Text." }])];
    expect(() => checkContent(pdf, "a.pdf", "pdf")).not.toThrow();
    expect(() => checkContent(docx, "a.docx", "docx")).not.toThrow();
    expect(() => checkContent(Buffer.from("\ufeff# Títle"), "a.md", "markdown")).not.toThrow();

    expect(() => checkContent(zip("word/document2.xml", Buffer.from("<w/>")), "a.docx", "docx")).not.toThrow();

    expect(() => checkContent(docx, "a.pdf", "pdf")).toThrow(/not a PDF/);
    expect(() => checkContent(pdf, "a.docx", "docx")).toThrow(/not a valid \.docx/);
    expect(() => checkContent(zip("xl/workbook.xml", Buffer.from("<x/>")), "sheet.docx", "docx")).toThrow(/not a valid \.docx/);
    expect(() => checkContent(docx, "a.txt", "text")).toThrow(/not a plain text file/);
    expect(() => checkContent(Buffer.from("Text", "utf16le"), "a.csv", "csv")).toThrow(/UTF-8/);
  });

  it("stops unpacking a Word file at the limit, whatever size it states", () => {
    const bomb = zip("word/document.xml", Buffer.alloc(5_000_000), 10);
    expect(bomb.length).toBeLessThan(10_000);
    expect(() => checkContent(bomb, "bomb.docx", "docx", 1_000_000)).toThrow(/unpacks to more/);
    expect(() => checkContent(bomb, "big.docx", "docx", 6_000_000)).not.toThrow();
  });

  it("refuses cut-off and damaged zips instead of failing oddly", () => {
    const docx = zip("word/document.xml", Buffer.from("<w/>".repeat(200)));
    for (let n = 0; n < docx.length; n++) expect(() => checkContent(docx.subarray(0, n), "a.docx", "docx")).toThrow(/a\.docx/);
    for (let n = 0; n < docx.length; n++) {
      const bad = Buffer.from(docx);
      bad[n]! ^= 0xff;
      try {
        checkContent(bad, "a.docx", "docx");
      } catch (err) {
        expect(err).toMatchObject({ code: "INGEST" });
      }
    }
  });
});

describe("opening files in a thread of their own", () => {
  it("gives the same document, and the reader's own message for a file it can't use", async () => {
    const doc = await parseDocumentBytes(makePdf([["Laptops are encrypted."]], "Devices"), "d.pdf");
    expect(doc).toMatchObject({ title: "Devices", type: "pdf", sections: [{ heading: "Page 1", text: "Laptops are encrypted." }] });
    await expect(parseDocumentBytes(makePdf([[]]), "scan.pdf")).rejects.toMatchObject({ code: "INGEST", message: expect.stringMatching(/scanned PDF/) });
  });

  it("gives up on a slow file, and reads the next one", async () => {
    const limits = { ms: 1, heapMb: 512 };
    const parser = new IsolatedParser(limits);
    const job = { bytes: makePdf([["Hello."]]), source: "slow.pdf", type: "pdf" as const };
    const [slow, next] = [parser.parse(job), parser.parse({ ...job, source: "next.pdf" })];
    await expect(slow.finally(() => (limits.ms = 60_000))).rejects.toMatchObject({ code: "INGEST", message: "slow.pdf took too long to open and was given up." });
    expect((await next).sections[0]!.text).toBe("Hello.");
  });

  it("survives a file that needs too much memory", async () => {
    const parser = new IsolatedParser({ ms: 60_000, heapMb: 32 });
    const huge = makePdf(Array.from({ length: 20_000 }, () => ["A line of text on a page."]));
    await expect(parser.parse({ bytes: huge, source: "huge.pdf", type: "pdf" })).rejects.toMatchObject({ code: "INGEST", message: "huge.pdf needs too much memory to open." });
  }, 70_000);
});
