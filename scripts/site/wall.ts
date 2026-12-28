/**
 * The text behind the opening of the KatoDoc page: the sample documents themselves, run together, with the one
 * sentence that answers the question left standing. `npm run build:site` writes it into site/index.html between the
 * wall comments, from data/docs, so it can't drift from the source.
 */
import { loadDocument } from "../../src/ingest/loaders";
import { sanitizeText } from "../../src/ingest/sanitize";
// @ts-expect-error plain JavaScript module, shared with the browser bundle
import { QUOTE } from "./scene-text.js";

// The quoted document stands last before the cut, so real policy text surrounds the sentence.
const FILES = ["handbook/onboarding.docx", "handbook/remote-work.md", "handbook/time-off.md", "policies/travel-expense.md", "policies/security-incident.md", "policies/equipment-policy.pdf", "notes/vendor-faq.txt"];
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function renderWall(): Promise<{ before: string; after: string }> {
  let all = "";
  for (const f of FILES) {
    const doc = await loadDocument(`data/docs/${f}`, f);
    for (const s of doc.sections) {
      // Sentences only: headings and dates would read as nonsense in running text.
      const paras = sanitizeText(s.text).text.split(/\n\s*\n|\n(?=[-*] )/).map((p) => p.replace(/\s+/g, " ").replace(/^[-*] /, "").trim());
      all += ` ${paras.filter((p) => p.endsWith(".")).join(" ")}`;
    }
  }
  all = all.replace(/\s+/g, " ").trim();
  const at = all.indexOf(QUOTE);
  if (at < 0) throw new Error("The quoted sentence is not in the sample documents");
  const rest = all.slice(at + QUOTE.length).trim();
  return { before: esc(all.slice(0, at).trim()), after: esc(`${rest} ${all.slice(0, 1200)}`.trim()) };
}

export function insertWall(html: string, wall: { before: string; after: string }): string {
  for (const [name, text] of Object.entries(wall)) {
    const re = new RegExp(`(<!-- wall:${name} -->)[\\s\\S]*?(<!-- /wall -->)`);
    if (!re.test(html)) throw new Error(`wall:${name} comment not found in site/index.html`);
    html = html.replace(re, (_m, a: string, b: string) => a + text + b);
  }
  return html;
}
