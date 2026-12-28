/**
 * The obligations on the KatoDoc page: every line with a deadline from the recorded reading of the sample documents
 * (data/samples-reading.json), and the sentence that changes in the demo. `npm run build:site` writes them into
 * site/index.html between the duties comments; building fails if a sentence is no longer in its document.
 */
import { readFile } from "node:fs/promises";
import { loadDocument } from "../../src/ingest/loaders";

interface Reading { documents: { file: string; obligations: { requirement: string; deadline: string | null; evidence: string }[] }[] }

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const capital = (s: string) => s[0]!.toUpperCase() + s.slice(1).replace(/\.$/, "");
const CHANGE = { file: "policies/security-incident.md", sentence: "Suspected incidents must be reported to security@halden.example within {} of discovery.", before: "1 hour", now: "30 minutes" };

export async function renderDuties(): Promise<string> {
  const reading = JSON.parse(await readFile("data/samples-reading.json", "utf8")) as Reading;
  const rows: string[] = [];
  for (const { file, obligations } of reading.documents) {
    const text = (await loadDocument(`data/docs/${file}`, file)).sections.map((s) => s.text).join("\n").replace(/\s+/g, " ");
    for (const o of obligations.filter((o) => o.deadline)) {
      if (!text.includes(o.evidence)) throw new Error(`Not word for word in ${file}: ${o.evidence}`);
      rows.push(`        <tr><th scope="row">${esc(capital(o.deadline!))}</th><td>${esc(capital(o.requirement))}<span class="loc">${esc(file.split("/").pop()!)}</span></td></tr>`);
    }
  }
  const [was, is] = [CHANGE.before, CHANGE.now].map((v) => CHANGE.sentence.replace("{}", v));
  if (!(await readFile(`data/docs/${CHANGE.file}`, "utf8")).includes(was!) || !(await readFile("demo/security-incident.md", "utf8")).includes(is!)) throw new Error("The changed sentence is not in the demo's documents");
  const changed = esc(CHANGE.sentence).replace("{}", `<del>${CHANGE.before}</del> <ins>${CHANGE.now}</ins>`);
  return `
      <table>
        <thead class="hide"><tr><th scope="col">By when</th><th scope="col">What</th></tr></thead>
        <tbody>
${rows.join("\n")}
        </tbody>
      </table>
      <p class="then">When a policy changes, it shows you what is different:</p>
      <p class="said">${changed}</p>
      `;
}

export function insertDuties(html: string, duties: string): string {
  const out = html.replace(/(<!-- duties:start[^>]*-->)[\s\S]*?(<!-- duties:end -->)/, (_m, a: string, b: string) => a + duties + b);
  if (!out.includes(duties)) throw new Error("duties:start / duties:end comments not found in site/index.html");
  return out;
}
