import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PreparedAnswers } from "../src/qa/prepared";
import type { QaResult } from "../src/qa/schema";

const result = (question: string, over: object = {}): QaResult => ({
  question, traceId: "t", retrieved: [], status: "answered", answer: "30 days.", citations: [], citationIssues: [], unsupportedClaims: [], ...over,
});
const file = async (content: string) => {
  const path = join(await mkdtemp(join(tmpdir(), "demo-")), "answers.json");
  await writeFile(path, content);
  return path;
};

describe("prepared answers", () => {
  const entry = (r: QaResult) => ({ documents: "docs1", model: "ollama:m", answeredAt: "2026-12-23T10:00:00.000Z", result: r });

  it("are given only for the same question, document text and model, and are marked as prepared", async () => {
    const path = await file(JSON.stringify({ answers: [entry(result("How long do I have?"))] }));
    const p = PreparedAnswers.load(path, "ollama:m");
    expect(p.get("how long do I have", "docs1")).toMatchObject({ prepared: true, answeredAt: "2026-12-23T10:00:00.000Z" });
    expect(p.get("How long have I got?", "docs1")).toBeUndefined();
    expect(p.get("How long do I have?", "docs2")).toBeUndefined();
    expect(PreparedAnswers.load(path, "anthropic:other").get("How long do I have?", "docs1")).toBeUndefined();
  });

  it("leave out answers that failed a check, and say so if the file is damaged", async () => {
    const bad = entry(result("q", { citationIssues: [{ chunkId: "a", quote: "x", problem: "quote_not_found" }] }));
    expect(PreparedAnswers.load(await file(JSON.stringify({ answers: [bad] })), "ollama:m").get("q", "docs1")).toBeUndefined();
    const damaged = await file("{");
    expect(() => PreparedAnswers.load(damaged, "ollama:m")).toThrow(/prepared answers/);
    expect(PreparedAnswers.load(undefined, "ollama:m").get("q", "docs1")).toBeUndefined();
  });
});

describe("the demo", () => {
  it("asks the questions the page offers, about a policy that says what the script says", async () => {
    const demo = JSON.parse(await readFile("demo/demo.json", "utf8"));
    const page = await readFile("server/ui/index.html", "utf8");
    const offered = [...page.matchAll(/data-question="([^"]+)"/g)].map((m) => m[1]);
    expect(demo.questions.map((q: { question: string }) => q.question)).toEqual(offered);
    const before = await readFile("data/docs/policies/security-incident.md", "utf8");
    const after = await readFile(demo.change.file, "utf8");
    expect(before).toContain("within 1 hour of discovery");
    expect(after).toContain("within 30 minutes of discovery");
    // Two sentences change and nothing else, so the change is easy to see.
    const lines = before.split("\n");
    expect(after.split("\n").filter((l, i) => l !== lines[i])).toHaveLength(2);
  });
});
