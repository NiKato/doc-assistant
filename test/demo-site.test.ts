import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { type DemoQuestion, loadRecording, type RecordedAnswer, renderDemo } from "../scripts/site/demo-page";
// @ts-expect-error plain JavaScript module, shared with the browser bundle
import * as scene from "../scripts/site/scene-text.js";
import { loadDocument } from "../src/ingest/loaders";
import { canonicalForMatch } from "../src/ingest/normalize";
import type { QaResult } from "../src/qa/schema";

const read = (p: string) => readFile(p, "utf8");
const documentText = async (source: string, changed: string | null) => {
  if (source === changed) return read("demo/security-incident.md");
  const path = source.replace(/^samples\//, "");
  const d = await loadDocument(`data/docs/${path}`, path);
  return [d.title, ...d.sections.map((s) => `${s.heading ?? ""}\n${s.text}`)].join("\n");
};

/** What strangers see must be what the app really says, and nothing else. */
describe("the public recorded demo", () => {
  it("is built from the app as it is now (if not: npm run build:site)", async () => {
    expect(await read("site/demo/index.html")).toBe(await renderDemo());
    expect(JSON.parse(await read("site/demo/recorded.json"))).toEqual(await loadRecording());
    for (const f of ["app.js", "app.css"]) expect(await read(`site/ui/${f}`)).toBe(await read(`server/ui/${f}`));
    for (const f of ["match.js", "recorded.js", "recorded.css"]) expect(await read(`site/demo/${f}`)).toBe(await read(`scripts/site/demo/${f}`));
  });

  it("quotes only what the documents say, before and after the change", async () => {
    const r = await loadRecording();
    for (const [state, changed] of [[r.before, null], [r.after, r.changed]] as const) {
      const answers = state.answers.map((a: { result: QaResult }) => a.result) as QaResult[];
      for (const a of answers) {
        if (a.status !== "answered") continue;
        expect(a.citations.length).toBeGreaterThan(0);
        expect([a.citationIssues, a.unsupportedClaims]).toEqual([[], []]);
        // Quotation marks around a quote aren't part of it (src/qa/verify.ts).
        for (const c of a.citations) expect(canonicalForMatch(await documentText(c.source, changed))).toContain(canonicalForMatch(c.quote.replace(/^["“”]+|["“”]+$/g, "")));
      }
    }
    // The guided steps ask about the policy that changes, before and after it does.
    expect(r.before.answers[1].result.answer).toContain("1 hour");
    expect(r.after.answers[1].result.answer).toContain("30 minutes");
    expect(r.before.answers[1].result.citations[0].source).toBe(r.changed);
  });

  it("has a right answer to every question on its list, and asked again whatever the policy change could touch", async () => {
    const r = await loadRecording();
    const listed = JSON.parse(await read("scripts/site/demo-questions.json")) as DemoQuestion[];
    const [before, after] = [r.before, r.after].map((s) => new Map((s.answers as RecordedAnswer[]).map((a) => [a.result.question, a.result])));
    expect([...before!.keys()].sort()).toEqual(listed.map((q) => q.question).sort());
    for (const { question, expect: status, says = [] } of listed) {
      const a = before!.get(question)!;
      expect([question, a.status]).toEqual([question, status]);
      if (a.status === "answered") for (const s of says) expect(a.answer.toLowerCase()).toMatch(new RegExp(s.toLowerCase().replaceAll(".", "\\.")));
      if (a.retrieved.some((p) => p.source === r.changed)) expect([...after!.keys()]).toContain(question);
    }
  });

  it("answers the question on the home page, from the same sentence", async () => {
    const [a, home] = [(await loadRecording()).before.answers[0].result, await read("site/index.html")];
    expect(a.question).toBe(scene.QUESTION);
    expect(home).toContain(a.question);
    expect(a.citations.map((c: { quote: string }) => c.quote.replace(/\.$/, ""))).toContain(scene.QUOTE.replace(/\.$/, ""));
  });

  it("offers the questions that were recorded, and holds no key or local path", async () => {
    const r = await loadRecording();
    const offered = [...(await renderDemo()).matchAll(/data-question="([^"]+)"/g)].map((m) => m[1]);
    const recorded = r.before.answers.map((a: { result: QaResult }) => a.result.question);
    expect(recorded).toEqual(expect.arrayContaining(offered));
    expect(JSON.stringify(r)).not.toMatch(/\/Users\/|Bearer|api[_-]?key|"userId"/i);
  });

  it("uses functions the app still has, and puts no recorded text into the page as HTML", async () => {
    const [app, js] = await Promise.all([read("server/ui/app.js"), read("scripts/site/demo/recorded.js")]);
    for (const f of [/^async function ask\(/m, /^function renderAnswer\(/m, /^async function loadDuties\(/m, /^async function loadDocuments\(/m, /^async function showChanges\(/m, /^const refreshState =/m, /^function reusedNote\(/m, /KEY_STORE = "docassist\.key"/]) expect(app).toMatch(f);
    expect(js + (await read("scripts/site/demo/match.js"))).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it.each(["index.html", "demo/index.html", "ui/app.css"])("%s asks for no file that isn't published", async (page) => {
    const text = (await read(`site/${page}`)).replace(/<!--[\s\S]*?-->/g, "");
    const files = [...text.matchAll(/(?:href|src)="([^"#:]+)"|url\(([^)#:]+)\)/g)].map((m) => (m[1] ?? m[2])!).filter((f) => f !== "/");
    expect(files.length).toBeGreaterThan(0);
    const missing = files.map((f) => f.split("#")[0]!).filter((f) => !existsSync(f.startsWith("/") ? join("site", f) : join("site", dirname(page), f)));
    expect(missing).toEqual([]);
  });
});
