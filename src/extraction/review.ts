/**
 * A person's changes to an extracted record: confirm a value the checks couldn't settle, or put in the right one.
 *
 * Works on the result as it came from the extraction and returns a new one, so undoing a change is leaving it out.
 * The record says which values are a person's (`person` on the field, and what the model had). A value still has to
 * fit its field's type: a confirmed date must be a real date.
 */
import { z } from "zod";
import { AppError } from "../errors";
import type { BatchItem } from "./export";
import type { ExtractionResult } from "./extract";
import { FIELD_TYPES, quoteStates, typeProblem, type CustomRecord, type FieldReport } from "./fields";

const Value = z.union([z.string().max(2000), z.number(), z.boolean(), z.array(z.string().max(2000)).max(200), z.null()]);
const Field = z.looseObject({
  name: z.string(),
  type: z.enum(FIELD_TYPES),
  required: z.boolean(),
  status: z.enum(["ok", "missing", "invalid", "empty"]),
  problems: z.array(z.string()),
});
const Result = z.looseObject({ status: z.string(), data: z.record(z.string(), z.unknown()).optional(), fields: z.array(Field).optional() });

/** What a person says about one field: the model's value is right, or this is the right one. */
export const FieldChange = z.object({ field: z.string(), confirm: z.literal(true).optional(), value: Value.optional() });
export type FieldChange = z.infer<typeof FieldChange>;

export const ReviewRequest = z.object({
  items: z.array(z.object({ file: z.string(), result: Result })).min(1),
  changes: z.array(FieldChange.extend({ item: z.number().int().min(0) })).max(5000),
});
export type ReviewRequest = z.infer<typeof ReviewRequest>;

const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

function tidy(value: z.infer<typeof Value>) {
  if (Array.isArray(value)) return value.map((v) => v.trim()).filter(Boolean);
  return typeof value === "string" ? value.trim() : value;
}

export function applyReview(request: ReviewRequest): BatchItem[] {
  const items = structuredClone(request.items) as unknown as BatchItem[];
  for (const change of request.changes) {
    const item = items[change.item];
    const result = item?.result;
    const field = result && result.status !== "error" ? result.fields?.find((f) => f.name === change.field) : undefined;
    if (!item || !result || result.status === "error" || !field) throw new AppError("INPUT", `No field ${change.field} in item ${change.item}.`);
    const data = result.data as CustomRecord;
    const before = data[field.name] ?? { value: null, evidence: null };
    if ((change.confirm === true) === (change.value !== undefined)) throw new AppError("INPUT", `${field.name}: send either "confirm": true or "value".`);

    const value = change.confirm ? before.value : tidy(change.value!);
    // Typing in the value that was already there says it is right.
    const confirms = change.confirm || (!isEmpty(value) && JSON.stringify(value) === JSON.stringify(before.value));
    if (change.confirm && isEmpty(value)) throw new AppError("INPUT", `${field.name} is empty: there is nothing to confirm.`);
    const problem = isEmpty(value) ? null : typeProblem(field.type, value);
    if (problem) throw new AppError("INPUT", `${field.name}: ${problem}.`);

    // The model's quote stays only if it passed its check, and states the new value too. Confirming a value doesn't
    // make a quote real that isn't in the document.
    const keepsQuote = field.status === "ok" && (confirms || (!isEmpty(value) && quoteStates(field.type, value, before.evidence)));
    data[field.name] = { value: isEmpty(value) ? null : value, evidence: keepsQuote ? before.evidence : null };
    if (!confirms) field.was = before.value ?? null;
    field.person = confirms ? "confirmed" : "corrected";
    field.status = !isEmpty(value) ? "ok" : field.required ? "missing" : "empty";
    field.problems = [];
    delete field.compare;
    delete field.seen;
    // A date or email used here is no longer an unused one for the other fields.
    for (const f of result.fields!) {
      if (!f.seen || f.type !== field.type || isEmpty(value)) continue;
      f.seen = f.seen.filter((s) => !quoteStates(field.type, value, s));
      if (!f.seen.length) delete f.seen;
    }
  }
  return items.map(({ file, result }) => ({ file, result: { ...settle(result), ...(result.removedPassages ? { removedPassages: result.removedPassages } : {}) } }));
}

/** The record's own status, from its fields as they are now. */
function settle(result: ExtractionResult<unknown>): ExtractionResult<unknown> {
  if (result.status === "error" || !result.fields?.some((f) => f.person)) return result;
  const { data, attempts, traceId } = result;
  const fields = result.fields as FieldReport[];
  const issues = fields.flatMap((f) => f.problems.map((p) => `${f.name}: ${p}`));
  const missing = fields.filter((f) => f.status === "missing").map((f) => f.name);
  if (issues.length) return { status: "invalid", data, issues, attempts, traceId, fields };
  if (missing.length) return { status: "incomplete", data, missing, attempts, traceId, fields };
  return { status: "ok", data, attempts, traceId, fields };
}
