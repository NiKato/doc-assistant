/** Fictional documents for trying the contract and invoice templates. Not in data/docs: the test sets search that folder. */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../errors";
import type { ExtractionKind } from "./schemas";

const DIR = join(import.meta.dirname, "../../data/samples-extract");

const EXAMPLES: { id: string; file: string; kind: ExtractionKind; title: string }[] = [
  { id: "contract", file: "service-agreement.md", kind: "contract", title: "A service agreement" },
  { id: "invoice", file: "invoice-without-date.txt", kind: "invoice", title: "An invoice with no date on it" },
];

/** What the page can offer; empty in an install without the files (the Docker image). */
export const extractionExamples = () => EXAMPLES.filter((e) => existsSync(join(DIR, e.file))).map(({ id, kind, title }) => ({ id, kind, title }));

export async function readExample(id: string): Promise<{ filename: string; bytes: Buffer }> {
  const e = EXAMPLES.find((x) => x.id === id);
  if (!e || !existsSync(join(DIR, e.file))) throw new AppError("NOT_FOUND", `No example "${id}".`);
  return { filename: e.file, bytes: await readFile(join(DIR, e.file)) };
}
