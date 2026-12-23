import { describe, expect, it } from "vitest";
import type { BatchItem } from "../src/extraction/export";
import { extractionResultsToCsv } from "../src/extraction/export";
import { buildFieldSpec, type CustomRecord } from "../src/extraction/fields";
import { applyReview, ReviewRequest } from "../src/extraction/review";

const TEXT = "From: Halden Robotics GmbH. Total 50 EUR, net 42 EUR. Date: 2 April 2026. Payable within 21 days.";
const spec = buildFieldSpec("c", "", [
  { name: "issuer", type: "string", required: true },
  { name: "total", type: "number" },
  { name: "issued", type: "date", required: true },
  { name: "due", type: "date" },
  { name: "paid", type: "boolean" },
  { name: "tags", type: "list" },
]);
const none = { value: null, evidence: null };
const data: CustomRecord = {
  issuer: { value: "Acme Ltd.", evidence: "From: Halden Robotics GmbH." },
  total: { value: 42, evidence: "Total 50 EUR, net 42 EUR." },
  issued: none,
  due: { value: "2026-04-23", evidence: "Payable within 21 days." },
  paid: none,
  tags: none,
};
const item = (): BatchItem => ({
  file: "a.txt",
  result: { status: "invalid", data, issues: ["due: x"], attempts: 1, traceId: "t", fields: spec.report!(data, TEXT) },
});
const review = (...changes: object[]) => {
  const [out] = applyReview(ReviewRequest.parse({ items: [item()], changes: changes.map((c) => ({ item: 0, ...c })) }));
  const result = out!.result as Extract<BatchItem["result"], { status: "invalid" }>;
  return { result, data: result.data as CustomRecord, field: (n: string) => result.fields!.find((f) => f.name === n)! };
};

describe("a person's changes to a record", () => {
  it("corrects a value, keeps what the model had, and settles the record's status", () => {
    const r = review({ field: "issuer", value: " Halden Robotics GmbH " }, { field: "issued", value: "2026-04-02" }, { field: "due", value: null });
    expect(r.result.status).toBe("ok");
    expect(r.data.issuer).toEqual({ value: "Halden Robotics GmbH", evidence: "From: Halden Robotics GmbH." });
    expect(r.field("issuer")).toMatchObject({ status: "ok", person: "corrected", was: "Acme Ltd." });
    expect(r.field("issuer").compare).toBeUndefined();
    expect(spec.report!(data, TEXT).find((f) => f.name === "issued")!.seen).toEqual(["2 April 2026"]);
    expect(review({ field: "due", value: null }).field("issued").seen).toEqual(["2 April 2026"]);
    expect(review({ field: "due", value: "2026-04-02" }).field("issued").seen).toBeUndefined();
    expect(r.data.due).toEqual(none);
    expect(r.field("due")).toMatchObject({ status: "empty", was: "2026-04-23", problems: [] });
  });

  it("keeps a quote only if it was checked and states the new value", () => {
    expect(review({ field: "total", value: 50 }).data.total!.evidence).toBe("Total 50 EUR, net 42 EUR.");
    expect(review({ field: "total", value: 60 }).data.total!.evidence).toBeNull();
    // Confirming a value whose check failed accepts the value, not its quote.
    const r = review({ field: "due", confirm: true });
    expect(r.data.due).toEqual({ value: "2026-04-23", evidence: null });
    expect(r.field("due").person).toBe("confirmed");
    expect(review({ field: "issuer", confirm: true }).data.issuer!.evidence).toBe("From: Halden Robotics GmbH.");
    // Typing in the model's own value is the same as confirming it.
    expect(review({ field: "due", value: "2026-04-23" })).toEqual(expect.objectContaining({ result: r.result }));
  });

  it("reports what is still open, and leaves an untouched record as it was", () => {
    expect(review({ field: "issuer", confirm: true }).result.status).toBe("invalid");
    expect(review({ field: "due", value: null }).result).toMatchObject({ status: "incomplete", missing: ["issued"] });
    expect(review().result).toEqual(item().result);
  });

  it("refuses values that don't fit the field, and changes that make no sense", () => {
    for (const c of [
      { field: "issued", value: "2026-02-30" },
      { field: "issued", value: "2 April 2026" },
      { field: "total", value: "50" },
      { field: "paid", value: "yes" },
      { field: "tags", value: "a" },
      { field: "issued", confirm: true },
      { field: "issuer" },
      { field: "issuer", confirm: true, value: "x" },
      { field: "nope", value: "x" },
    ]) expect(() => review(c), JSON.stringify(c)).toThrow();
    expect(review({ field: "tags", value: [" a ", ""] }).data.tags!.value).toEqual(["a"]);
    expect(review({ field: "paid", value: false }).data.paid!.value).toBe(false);
  });

  it("names a person's values in the CSV", () => {
    const items = applyReview(ReviewRequest.parse({ items: [item()], changes: [{ item: 0, field: "issuer", value: "Halden" }, { item: 0, field: "due", confirm: true }] }));
    expect(extractionResultsToCsv(items)).toContain("confirmed by a person: due; corrected by a person: issuer");
  });
});
