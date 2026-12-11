import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";
import { AppError } from "../errors";
import type { NormalizedDocument, Section } from "../types";
import { normalizeText } from "./normalize";

/**
 * PDF → one section per page ("Page 3"), so citations can point a reader to a page.
 *
 * PDFs store positioned text, not paragraphs: lines break mid-sentence and words are
 * hyphenated across lines. We reflow lines into paragraphs before chunking. Scanned
 * PDFs (images, no text layer) are rejected with a clear error: OCR is out of scope.
 */
export async function parsePdf(data: Uint8Array, source: string, fallbackTitle: string): Promise<NormalizedDocument> {
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(data));
  } catch (err) {
    throw new AppError("INGEST", `Could not open PDF ${source} (corrupt or password-protected?)`, { cause: err });
  }
  const { text: pages } = await extractText(pdf, { mergePages: false });
  const sections: Section[] = pages
    .map((pageText, i) => ({ heading: `Page ${i + 1}`, text: normalizeText(reflowPdfText(pageText)) }))
    .filter((s) => s.text.length > 0);

  if (sections.length === 0) {
    throw new AppError("INGEST", `${source} has no extractable text — likely a scanned PDF. OCR is not supported.`);
  }
  const meta = await pdf.getMetadata().catch(() => undefined);
  const metaTitle = (meta?.info as Record<string, unknown> | undefined)?.["Title"];
  const title = typeof metaTitle === "string" && metaTitle.trim() ? metaTitle.trim() : fallbackTitle;
  await pdf.loadingTask.destroy(); // free the worker and parsed document
  return { source, type: "pdf", title, sections };
}

/** Rejoin hyphenated words and wrapped lines; keep breaks after sentence ends and around heading-like short lines. */
export function reflowPdfText(text: string): string {
  const lines = text
    .replace(/(\p{L})-\n(\p{Ll})/gu, "$1$2")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  let out = "";
  lines.forEach((line, i) => {
    if (i === 0) {
      out = line;
      return;
    }
    const prev = lines[i - 1]!;
    const prevEndsSentence = /[.!?:;]$/.test(prev);
    const prevLooksLikeHeading = prev.length < 50 && !/[.,;]$/.test(prev) && /^\p{Lu}/u.test(line);
    out += prevEndsSentence || prevLooksLikeHeading ? `\n\n${line}` : ` ${line}`;
  });
  return out;
}

/**
 * DOCX → HTML via mammoth (which maps Word heading styles to <h1>…<h6>), then to the
 * Markdown-like text our Markdown parser already understands. Reusing that parser means
 * Word documents get the same heading-path sections as .md files.
 */
export async function docxToMarkdown(data: Buffer, source: string): Promise<string> {
  let html: string;
  try {
    const result = await mammoth.convertToHtml(
      { buffer: data },
      { styleMap: ["p[style-name='List Bullet'] => ul > li:fresh", "p[style-name='List Paragraph'] => ul > li:fresh"] },
    );
    html = result.value;
  } catch (err) {
    throw new AppError("INGEST", `Could not read Word document ${source} (not a valid .docx?)`, { cause: err });
  }
  return htmlToMarkdown(html);
}

export function htmlToMarkdown(html: string): string {
  return decodeEntities(
    html
      .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/g, (_, level: string, inner: string) => `\n\n${"#".repeat(Number(level))} ${inner}\n\n`)
      .replace(/<li[^>]*>/g, "\n- ")
      .replace(/<br\s*\/?>/g, "\n")
      .replace(/<\/(p|ul|ol|table)>/g, "\n\n")
      .replace(/<\/t[dh]>/g, " | ")
      .replace(/<\/tr>/g, "\n")
      .replace(/<img[^>]*>/g, "")
      .replace(/<[^>]+>/g, ""),
  );
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}
