import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { AppError } from "../errors";
import type { NormalizedDocument, Section, SourceType } from "../types";
import { docxToMarkdown, parsePdf } from "./binaryLoaders";
import { checkContent } from "./fileCheck";
import { IsolatedParser } from "./isolated";
import { normalizeText } from "./normalize";

const EXTENSIONS: Record<string, SourceType> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".txt": "text",
  ".json": "json",
  ".csv": "csv",
  ".pdf": "pdf",
  ".docx": "docx",
};

type TextSourceType = Exclude<SourceType, "pdf" | "docx">;

export function sourceTypeFor(path: string): SourceType | undefined {
  return EXTENSIONS[extname(path).toLowerCase()];
}

/** Load and parse one file. `source` is the stable relative identifier stored with every chunk. */
export async function loadDocument(absPath: string, source: string): Promise<NormalizedDocument> {
  if (!sourceTypeFor(absPath)) throw new AppError("INGEST", `Unsupported file type: ${source}`);
  return parseDocumentBytes(await readFile(absPath), source);
}

const isolated = new IsolatedParser();

/** Parse file contents already in memory (e.g. an upload). The type comes from `source`'s extension, and the content must fit it. */
export async function parseDocumentBytes(bytes: Buffer, source: string): Promise<NormalizedDocument> {
  const type = sourceTypeFor(source);
  if (!type) throw new AppError("INPUT", `Unsupported file type: ${source} (use .md, .txt, .json, .csv, .pdf or .docx)`);
  checkContent(bytes, source, type);
  if (type === "pdf" || type === "docx") return isolated.parse({ bytes, source, type });
  return parseDocument(bytes.toString("utf8"), source, type);
}

/** Without the checks and limits above; they are around the thread this runs in. Binary formats: PDF (one section per page) and Word (heading-based sections, like Markdown). */
export async function parseBinaryDocument(data: Buffer, source: string, type: "pdf" | "docx"): Promise<NormalizedDocument> {
  const fallbackTitle = titleFromPath(source);
  if (type === "pdf") return parsePdf(data, source, fallbackTitle);
  return parseMarkdown(await docxToMarkdown(data, source), source, fallbackTitle, "docx");
}

const titleFromPath = (source: string) => basename(source, extname(source)).replace(/[-_]+/g, " ");

export function parseDocument(raw: string, source: string, type: TextSourceType): NormalizedDocument {
  const fallbackTitle = titleFromPath(source);
  switch (type) {
    case "markdown":
      return parseMarkdown(raw, source, fallbackTitle);
    case "text":
      return { source, type, title: fallbackTitle, sections: nonEmpty([{ heading: null, text: normalizeText(raw) }]) };
    case "json":
      return parseJson(raw, source, fallbackTitle);
    case "csv":
      return parseCsvDocument(raw, source, fallbackTitle);
  }
}

// ---------------------------------------------------------------- markdown

function parseMarkdown(
  raw: string,
  source: string,
  fallbackTitle: string,
  type: "markdown" | "docx" = "markdown",
): NormalizedDocument {
  const text = raw.replace(/^---\n[\s\S]*?\n---\n/, ""); // strip YAML front matter
  const lines = text.split(/\r?\n/);
  let title: string | undefined;
  const stack: { level: number; text: string }[] = [];
  const sections: Section[] = [];
  let buffer: string[] = [];
  let inFence = false;

  const flush = () => {
    const body = normalizeText(buffer.join("\n"));
    if (body) sections.push({ heading: stack.length ? stack.map((h) => h.text).join(" > ") : null, text: body });
    buffer = [];
  };

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = inFence ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) {
      buffer.push(line);
      continue;
    }
    flush();
    const level = m[1]!.length;
    const headingText = m[2]!.trim();
    if (level === 1 && title === undefined) {
      title = headingText; // the H1 is the document title, not a section
      continue;
    }
    while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop();
    stack.push({ level, text: headingText });
  }
  flush();
  return { source, type, title: title ?? fallbackTitle, sections };
}

// ---------------------------------------------------------------- json

function parseJson(raw: string, source: string, fallbackTitle: string): NormalizedDocument {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    throw new AppError("INGEST", `Invalid JSON in ${source}`, { cause: err });
  }
  const sections: Section[] = [];
  collectJsonSections(value, null, sections);
  const title =
    isRecord(value) && typeof value["title"] === "string" ? value["title"] : fallbackTitle;
  return { source, type: "json", title, sections: nonEmpty(sections) };
}

/** Arrays of objects become one section per record (good retrieval granularity); scalars are flattened to "path: value". */
function collectJsonSections(value: unknown, heading: string | null, out: Section[]): void {
  if (Array.isArray(value) && value.every(isRecord)) {
    value.forEach((item, i) => {
      const label = recordLabel(item) ?? `item ${i + 1}`;
      collectJsonSections(item, heading ? `${heading} > ${label}` : label, out);
    });
    return;
  }
  if (isRecord(value)) {
    const lines: string[] = [];
    for (const [key, child] of Object.entries(value)) {
      if (heading === null && key === "title" && typeof child === "string") continue; // used as document title
      if (Array.isArray(child) && child.length > 0 && child.every(isRecord)) {
        collectJsonSections(child, heading ? `${heading} > ${key}` : key, out);
      } else {
        flatten(child, key, lines);
      }
    }
    if (lines.length) out.push({ heading, text: normalizeText(lines.join("\n")) });
    return;
  }
  const lines: string[] = [];
  flatten(value, heading ?? "value", lines);
  out.push({ heading, text: normalizeText(lines.join("\n")) });
}

function flatten(value: unknown, path: string, lines: string[]): void {
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) flatten(v, `${path}.${k}`, lines);
  } else if (Array.isArray(value)) {
    if (value.every((v) => !isRecord(v) && !Array.isArray(v))) lines.push(`${humanize(path)}: ${value.join("; ")}`);
    else value.forEach((v, i) => flatten(v, `${path}[${i}]`, lines));
  } else if (value !== null && value !== undefined) {
    lines.push(`${humanize(path)}: ${String(value)}`);
  }
}

function recordLabel(r: Record<string, unknown>): string | undefined {
  for (const key of ["name", "title", "id", "key"]) {
    const v = r[key];
    if (typeof v === "string" || typeof v === "number") return String(v);
  }
  return undefined;
}

// ---------------------------------------------------------------- csv

function parseCsvDocument(raw: string, source: string, fallbackTitle: string): NormalizedDocument {
  const rows = parseCsv(raw);
  const [header, ...body] = rows;
  if (!header || header.length === 0) return { source, type: "csv", title: fallbackTitle, sections: [] };
  const sections: Section[] = body
    .filter((row) => row.some((cell) => cell.trim() !== ""))
    .map((row) => ({
      heading: `${humanize(header[0] ?? "row")}: ${row[0] ?? ""}`,
      text: normalizeText(header.map((h, i) => `${humanize(h)}: ${row[i] ?? ""}`).join("\n")),
    }));
  return { source, type: "csv", title: fallbackTitle, sections };
}

/** Minimal RFC 4180 parser: quoted fields, escaped quotes, embedded commas/newlines. */
export function parseCsv(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const text = raw.replace(/^﻿/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.map((r) => r.map((cell) => cell.trim()));
}

// ---------------------------------------------------------------- helpers

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function humanize(key: string): string {
  return key.replace(/[_]+/g, " ");
}

function nonEmpty(sections: Section[]): Section[] {
  return sections.filter((s) => s.text.length > 0);
}
