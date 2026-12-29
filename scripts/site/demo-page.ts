/**
 * The public recorded demo (site/demo/): the app's own page, script and styles, with recorded responses instead of a server.
 * Everything here is made from server/ui/ and scripts/site/, so it can't drift from the app. test/demo-site.test.ts checks that.
 */
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import type { QaResult } from "../../src/qa/schema";

const TITLE = "KatoDoc: recorded demo";
const ABOUT = "Click through the real app with a made-up company’s documents: checked answers, refusals, who must do what, and what happens when a policy changes.";

export interface RecordedAnswer { answeredAt: string; seconds: number; result: QaResult }
/** A question the demo answers: what a right answer must say (record-questions.ts), and the words people ask it with (demo/match.js). */
export interface DemoQuestion { question: string; expect: QaResult["status"]; /** "a|b": either will do. */ says?: string[]; about: string[]; words: string }

/** The recorded answers as they were saved, with the words that lead to each. A question without an answer is left out. */
export async function loadRecording() {
  const recording = JSON.parse(await readFile("scripts/site/demo-recorded.json", "utf8"));
  const questions = JSON.parse(await readFile("scripts/site/demo-questions.json", "utf8")) as DemoQuestion[];
  const recorded = new Set((recording.before.answers as RecordedAnswer[]).map((a) => a.result.question));
  return { ...recording, questions: questions.filter((q) => recorded.has(q.question)).map(({ question, about, words }) => ({ question, about, words })) };
}

const swap = (html: string, from: string, to: string) => {
  if (html.split(from).length !== 2) throw new Error(`server/ui/index.html has changed: expected exactly one ${from}`);
  return html.replace(from, () => to);
};

export async function renderDemo(): Promise<string> {
  const recording = await loadRecording();
  const last = [recording.before, recording.after].flatMap((r) => r.answers as RecordedAnswer[]).map((a) => a.answeredAt).sort().at(-1)!;
  const date = new Date(last).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const guide = (await readFile("scripts/site/demo/guide.html", "utf8")).replace("{{date}}", date);
  let html = await readFile("server/ui/index.html", "utf8");
  html = swap(html, "<title>KatoDoc document assistant</title>", `<title>${TITLE}</title>
<meta name="description" content="${ABOUT}">
<meta property="og:title" content="${TITLE}">
<meta property="og:description" content="${ABOUT}">
<meta property="og:url" content="https://katodoc.vercel.app/demo/">
<meta property="og:image" content="https://katodoc.vercel.app/og.png">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'">`);
  html = swap(html, '<link rel="stylesheet" href="/ui/app.css">', '<link rel="stylesheet" href="/ui/app.css">\n<link rel="stylesheet" href="/demo/recorded.css">');
  html = swap(html, '<script src="/ui/app.js" defer></script>', '<script src="/demo/match.js" defer></script>\n<script src="/demo/recorded.js" defer></script>\n<script src="/ui/app.js" defer></script>');
  html = swap(html, '<h1 class="name">KatoDoc</h1>', '<h1 class="name"><a href="/">KatoDoc</a></h1>');
  html = swap(html, "</header>\n", `</header>\n\n${guide}`);
  html = swap(html, "e.g. How long do I have to return my laptop when I leave?", "e.g. How much can I expense for a new monitor?");
  // Reading your own files needs the model, so that tab isn't part of a recording.
  return swap(html, 'id="tab-extract" aria-controls="extract" aria-selected="false"', 'id="tab-extract" aria-controls="extract" aria-selected="false" hidden');
}

export async function buildDemo(): Promise<void> {
  await mkdir("site/demo", { recursive: true });
  await mkdir("site/ui", { recursive: true });
  await writeFile("site/demo/index.html", await renderDemo());
  await writeFile("site/demo/recorded.json", JSON.stringify(await loadRecording()));
  for (const f of ["match.js", "recorded.js", "recorded.css"]) await cp(`scripts/site/demo/${f}`, `site/demo/${f}`);
  for (const f of ["app.js", "app.css"]) await cp(`server/ui/${f}`, `site/ui/${f}`);
  await cp("server/ui/fonts", "site/ui/fonts", { recursive: true });
}
