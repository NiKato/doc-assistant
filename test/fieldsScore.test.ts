import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { scoreFields, type GoldRecord } from "../evals/fieldsScore";
import { extractionResultsToCsv } from "../src/extraction/export";
import { buildFieldSpec, checkFields, fieldReport, textInQuote, type CustomRecord } from "../src/extraction/fields";
import { extractionSpecs } from "../src/extraction/schemas";
import { canonicalForMatch } from "../src/ingest/normalize";
import { parseDocumentBytes } from "../src/ingest/loaders";
import { documentText } from "../src/service";

describe("text values and their quotes", () => {
  it("accepts the quote's own words, and asks for a look at anything else", () => {
    for (const [value, quote] of [
      ["Halden Robotics GmbH", "An: Halden Robotics GmbH, Berlin"],
      ["EUR", "Gesamtbetrag 1.368,50 €"],
      ["six weeks notice", "with six weeks' written notice"],
      ["3 month", "3 months"],
    ]) expect(textInQuote(value!, quote!), value).toBe(true);
    for (const [value, quote] of [
      ["Acme Ltd.", "From: Halden Robotics GmbH"],
      ["TW-5522", "Invoice no. TW-5521"],
      ["USD", "Total 50 €"],
      ["3 months", "with three months' notice"],
    ]) expect(textInQuote(value!, quote!), value).toBe(false);
  });

  it("marks the field without failing the record, and says so in the CSV", () => {
    const text = "From: Halden Robotics GmbH\nInvoice no. TW-5521";
    const spec = buildFieldSpec("c", "", [{ name: "issuer", type: "string" }, { name: "number", type: "string" }]);
    const data: CustomRecord = {
      issuer: { value: "Acme Ltd.", evidence: "From: Halden Robotics GmbH" },
      number: { value: "TW-5521", evidence: "Invoice no. TW-5521" },
    };
    expect(checkFields(spec.fields, data, text).size).toBe(0);
    const fields = fieldReport(spec.fields, data, text);
    expect(fields.map((f) => [f.status, f.compare])).toEqual([["ok", true], ["ok", undefined]]);
    const csv = extractionResultsToCsv([{ file: "a.txt", result: { status: "ok", data, attempts: 1, traceId: "t", fields } }]);
    expect(csv).toContain("compare with the quote: issuer");
  });
});

describe("values the model may have missed", () => {
  it("lists the unused dates and emails beside an empty field, as written", () => {
    const spec = buildFieldSpec("c", "", [{ name: "issued", type: "date" }, { name: "due", type: "date", required: true }, { name: "contact", type: "email" }]);
    const none = { value: null, evidence: null };
    const seen = (text: string, data: CustomRecord = {}) => fieldReport(spec.fields, { issued: none, due: none, contact: none, ...data }, text).map((f) => f.seen);
    const text = "Date: April 2, 2026. Order of 19 March 2026, zahlbar bis 28.04.2026 (14. März 2026). Room 12 seats 2026. Ask a@b.example.";
    const dates = ["April 2, 2026", "19 March 2026", "28.04.2026", "14. März 2026"];
    expect(seen(text)).toEqual([dates, dates, ["a@b.example"]]);
    // A date that a field already uses isn't offered for another.
    expect(seen(text, { issued: { value: "2026-04-02", evidence: "Date: April 2, 2026" } })[1]).toEqual(dates.slice(1));
    expect(seen("March 2026, within 21 days")).toEqual([undefined, undefined, undefined]);
  });
});

describe("the contract and invoice test set", () => {
  it("lists a value for every field, and every value it lists is in its document", async () => {
    const gold = (await readFile("evals/fields.jsonl", "utf8")).trim().split("\n").map((l) => JSON.parse(l) as GoldRecord);
    expect(gold).toHaveLength(6);
    for (const g of gold) {
      const { fields } = extractionSpecs[g.kind];
      expect(Object.keys(g.expect).sort(), g.file).toEqual(fields.map((f) => f.name).sort());
      const text = canonicalForMatch(documentText(await parseDocumentBytes(await readFile(g.file), basename(g.file))));
      for (const f of fields.filter((x) => ["string", "list", "email"].includes(x.type))) {
        const wants = [g.expect[f.name]].flat().filter((v) => v !== null) as string[];
        const found = wants.filter((w) => text.includes(canonicalForMatch(w)));
        expect(f.type === "list" ? found.length === wants.length : !wants.length || found.length > 0, `${g.file} ${f.name}`).toBe(true);
      }
    }
  });

  it("tells a wrong value that is marked from one shown as checked", () => {
    const text = "From: Halden Robotics GmbH. Total 50 EUR, payable within 21 days.";
    const spec = buildFieldSpec("c", "", [
      { name: "issuer", type: "string" }, { name: "customer", type: "string" }, { name: "total", type: "number" }, { name: "due", type: "date" }, { name: "paid", type: "boolean" },
    ]);
    const data: CustomRecord = {
      issuer: { value: "Halden Robotics GmbH", evidence: "From: Halden Robotics GmbH." },
      customer: { value: "Halden Robotics GmbH", evidence: "From: Halden Robotics GmbH." },
      total: { value: null, evidence: null },
      due: { value: "2026-04-10", evidence: "payable within 21 days" },
      paid: { value: null, evidence: null },
    };
    const gold = { file: "a", kind: "invoice" as const, expect: { issuer: "Halden Robotics", customer: null, total: 50, due: null, paid: [null, false] } };
    const outcomes = scoreFields(gold, spec.fields, data, fieldReport(spec.fields, data, text)).map((s) => s.outcome);
    expect(outcomes).toEqual(["right", "slipped", "missed", "caught", "right"]);
  });
});
