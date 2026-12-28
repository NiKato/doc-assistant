/**
 * The "Pick a question" panel of the KatoDoc page, as plain HTML. `npm run build:site` writes it into
 * site/index.html between the ask:start and ask:end comments.
 *
 * answers.json is copied from the accepted test run (evals/results/baseline-full.json); only the
 * notes are ours. The text around each quote is read from data/docs here, so it can't drift from the source.
 */
import { readFile } from "node:fs/promises";
import { loadDocument } from "../../src/ingest/loaders";

export interface SavedAnswer {
  id: string;
  question: string;
  pass: boolean;
  latencyMs: number;
  detail: { status: string; answer?: string; citations?: string[]; reason?: string; clarifyingQuestion?: string };
  note?: string;
}

export const loadAnswers = async () => JSON.parse(await readFile("scripts/site/answers.json", "utf8")) as SavedAnswer[];

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** "policies/x.pdf#1: \"quote\"" → its document and the quote. */
export function parseCitation(citation: string): { source: string; quote: string } {
  const m = /^(.+?)#\d+: "([\s\S]+)"$/.exec(citation);
  if (!m) throw new Error(`Unexpected citation: ${citation}`);
  return { source: m[1]!, quote: m[2]! };
}

async function passages(citations: string[]): Promise<string> {
  const found = new Map<string, { loc: string; text: string; quotes: string[] }>();
  for (const { source, quote } of citations.map(parseCitation)) {
    const doc = await loadDocument(`data/docs/${source}`, source);
    // A quote can run over a paragraph break, but not over a section.
    const section = doc.sections.find((s) => s.text.includes(quote));
    if (!section) throw new Error(`Quote not found word for word in ${source}: ${quote}`);
    const file = source.split("/").pop()!;
    const loc = `${file}, ${file.endsWith(".pdf") ? section.heading!.toLowerCase() : section.heading}`;
    const entry = found.get(loc) ?? { loc, text: section.text, quotes: [] };
    entry.quotes.push(quote);
    found.set(loc, entry);
  }
  return [...found.values()].map(({ loc, text, quotes }) => {
    // Only the paragraphs that were quoted, each in full.
    const paras = text.split("\n\n").filter((para) => quotes.some((q) => para.includes(q))).map((para) => {
      let html = esc(para);
      for (const q of quotes) html = html.replace(esc(q), `<mark>${esc(q)}</mark>`);
      return `<p>${html}</p>`;
    });
    if (!paras.length) throw new Error(`Quote runs over a paragraph break in ${loc}`);
    return `<blockquote><p class="loc">${esc(loc)}</p>${paras.join("")}</blockquote>`;
  }).join("");
}

export async function renderAsk(): Promise<string> {
  const items = await Promise.all((await loadAnswers()).map(async (a, i) => {
    const d = a.detail, said = d.status === "insufficient_context" ? "Not in the documents." : (d.answer ?? d.clarifyingQuestion!);
    const tag = !a.pass ? `<p class="tag bad">One quote rejected</p>` : d.status === "answered" ? `<p class="tag ok">Quote verified</p>` : "";
    return `      <details name="ask"${i === 0 ? " open" : ""}>
        <summary>${esc(a.question)}</summary>
        <p class="said">${esc(said)}</p>
        ${d.citations ? await passages(d.citations) : ""}
        ${tag}
        ${a.note ? `<p>${esc(a.note)}</p>` : ""}
      </details>`.replace(/\n\s+(?=\n)/g, "");
  }));
  return `\n${items.join("\n")}\n      `;
}

export function insertAsk(html: string, ask: string): string {
  const out = html.replace(/(<!-- ask:start[^>]*-->)[\s\S]*?(<!-- ask:end -->)/, (_m, a: string, b: string) => a + ask + b);
  if (!out.includes(ask)) throw new Error("ask:start / ask:end comments not found in site/index.html");
  return out;
}
