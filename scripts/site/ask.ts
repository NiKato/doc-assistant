/**
 * The "Pick a question" panel of the KatoDoc page, as plain HTML. `npm run build:site` writes it into
 * site/index.html between the ask:start and ask:end comments.
 *
 * answers.json is copied from the accepted test run (evals/results/baseline-full.json, 28 of 29); only the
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
    const paras = text.split("\n\n").map((para) => {
      let html = esc(para);
      for (const q of quotes) html = html.replace(esc(q), `</span><mark>${esc(q)}</mark><span class="off">`);
      const heading = !/[.:]$/.test(para);
      return `<p${heading ? ' class="h off"' : ""}><span class="off">${html}</span></p>`.replace(/<span class="off">\s*<\/span>/g, "");
    });
    return `<div class="page"><div class="loc"><span>${esc(loc)}</span><span>fictional sample document</span></div>${paras.join("")}</div>`;
  }).join("");
}

const seconds = (ms: number) => (ms < 1000 ? `${(ms / 1000).toFixed(1)} seconds` : `${Math.round(ms / 1000)} seconds`);

export async function renderAsk(): Promise<string> {
  const items = await Promise.all((await loadAnswers()).map(async (a, i) => {
    const d = a.detail, said = d.answer ?? d.clarifyingQuestion ?? d.reason!;
    const count = d.citations?.length ?? 0;
    const tag = !a.pass ? ["bad", "Counted as a failure"]
      : d.status === "answered" ? ["ok", count > 1 ? `${count} quotes verified` : "Quote verified"]
      : d.status === "needs_clarification" ? ["ask", "Asked which one"] : ["no", "Declined"];
    const es = a.question.startsWith("¿") ? ' lang="es"' : "";
    return `      <h3><button type="button" aria-controls="ask-${i + 1}"${es}><span>${esc(a.question)}</span></button></h3>
      <div class="sheet" id="ask-${i + 1}" data-state="${tag[0]}">
        <p class="said">${d.status === "answered" ? esc(said) : `“${esc(said)}”`}</p>
        ${d.citations ? await passages(d.citations) : ""}
        <div class="verdict"><span class="tag ${tag[0]}">${tag[1]}</span><span class="took">${seconds(a.latencyMs)}</span>${a.note ? `<span class="small">${esc(a.note)}</span>` : ""}</div>
      </div>`.replace(/\n\s+\n/g, "\n");
  }));
  return `\n${items.join("\n")}\n      `;
}

export function insertAsk(html: string, ask: string): string {
  const out = html.replace(/(<!-- ask:start[^>]*-->)[\s\S]*?(<!-- ask:end -->)/, (_m, a: string, b: string) => a + ask + b);
  if (!out.includes(ask)) throw new Error("ask:start / ask:end comments not found in site/index.html");
  return out;
}
