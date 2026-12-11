/**
 * Configurable extraction: describe the fields you want, get a spec the extraction engine can run.
 *
 * Every field comes back as { value, evidence }: the value, and a quote copied word for word from the
 * document that states it. Validation, in code:
 *   - shape: types are enforced while the model writes its output (structured output);
 *   - format: dates must be real YYYY-MM-DD dates, emails valid and present in the document;
 *   - evidence: every quote must appear in the document, and a number must appear in its own quote;
 *   - required: a required field the document doesn't state is reported as missing, not retried, so the
 *     model is never pushed into guessing a value.
 * Problems with format or evidence go back to the model for a bounded retry (EXTRACTION_MAX_ATTEMPTS).
 * Whatever is still wrong after that is marked per field, so nothing invalid passes as checked.
 */
import { z } from "zod";
import { AppError } from "../errors";
import { canonicalForMatch } from "../ingest/normalize";
import type { ExtractionSpec } from "./schemas";

export const FIELD_TYPES = ["string", "number", "date", "email", "boolean", "list"] as const;

export const FieldDef = z.object({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/, "field names are lower_snake_case, up to 40 characters, starting with a letter"),
  type: z.enum(FIELD_TYPES),
  description: z.string().max(300).default(""),
  required: z.boolean().default(false),
});
export type FieldDef = z.infer<typeof FieldDef>;

export const FieldDefs = z
  .array(FieldDef)
  .min(1, "give at least one field")
  .max(30, "at most 30 fields")
  .refine((fs) => new Set(fs.map((f) => f.name)).size === fs.length, "field names must be unique");

export type FieldStatus = "ok" | "missing" | "invalid" | "empty";

/** Per-field outcome, so a reviewer sees exactly which values are checked and which aren't. */
export interface FieldReport {
  name: string;
  required: boolean;
  /** ok: value with verified evidence · missing: required but not found · empty: optional, not found · invalid: see problems */
  status: FieldStatus;
  problems: string[];
}

type FieldValue = { value: unknown; evidence: string | string[] | null };
export type CustomRecord = Record<string, FieldValue>;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function valueSchema(f: FieldDef) {
  const hint = f.description ? ` ${f.description}` : "";
  switch (f.type) {
    case "string":
      return z.string().nullable().describe(`Text as stated in the document, or null.${hint}`);
    case "number":
      return z.number().nullable().describe(`A number (no units or currency symbols), or null.${hint}`);
    case "date":
      return z.string().nullable().describe(`Date formatted YYYY-MM-DD, or null.${hint}`);
    case "email":
      return z.string().nullable().describe(`Email address exactly as written, or null.${hint}`);
    case "boolean":
      return z.boolean().nullable().describe(`true or false only if the document says so explicitly, otherwise null.${hint}`);
    case "list":
      return z.array(z.string()).nullable().describe(`Each item as stated, or null if none.${hint}`);
  }
}

export function fieldsSchema(fields: FieldDef[]) {
  const shape: Record<string, z.ZodType> = {};
  for (const f of fields) {
    shape[f.name] = z.object({
      value: valueSchema(f),
      evidence:
        f.type === "list"
          ? z.array(z.string()).nullable().describe("For each item, an exact quote from the document that states it. null when value is null.")
          : z.string().nullable().describe("An exact quote from the document that states the value. null when value is null."),
    });
  }
  return z.object(shape);
}

const digits = (s: string) => s.replace(/\D/g, "");

/** Format and evidence problems per field. Missing values are not problems here: see `fieldReport`. */
export function checkFields(fields: FieldDef[], data: CustomRecord, sourceText: string): Map<string, string[]> {
  const src = canonicalForMatch(sourceText);
  const inDoc = (q: string) => q.trim() !== "" && src.includes(canonicalForMatch(q));
  const out = new Map<string, string[]>();
  for (const f of fields) {
    const problems: string[] = [];
    const fv = data[f.name] ?? { value: null, evidence: null };
    const v = fv.value;
    const empty = v === null || v === undefined || (Array.isArray(v) && v.length === 0) || (typeof v === "string" && v.trim() === "");
    if (!empty) {
      if (f.type === "date" && typeof v === "string") {
        const d = new Date(`${v}T00:00:00Z`);
        if (!ISO_DATE.test(v) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) problems.push(`"${v}" is not a valid YYYY-MM-DD date`);
      }
      if (f.type === "email" && typeof v === "string") {
        if (!EMAIL.test(v)) problems.push(`"${v}" is not a valid email`);
        else if (!src.includes(v.toLowerCase())) problems.push(`"${v}" does not appear in the document`);
      }
      if (f.type === "list") {
        const items = v as string[];
        const ev = Array.isArray(fv.evidence) ? fv.evidence : [];
        if (ev.length !== items.length) problems.push(`give one evidence quote per item (${items.length} items, ${ev.length} quotes)`);
        ev.forEach((q, i) => {
          if (!inDoc(q)) problems.push(`evidence for item ${i + 1} is not an exact quote from the document: "${q.slice(0, 80)}"`);
        });
      } else {
        const ev = typeof fv.evidence === "string" ? fv.evidence : "";
        if (!ev.trim()) problems.push("evidence quote is missing");
        else if (!inDoc(ev)) problems.push(`evidence is not an exact quote from the document: "${ev.slice(0, 80)}"`);
        else if (f.type === "number" && typeof v === "number") {
          const whole = digits(String(Math.trunc(Math.abs(v))));
          if (whole && !digits(ev).includes(whole)) problems.push(`${v} does not appear in its evidence quote`);
        }
      }
    }
    if (problems.length) out.set(f.name, problems);
  }
  return out;
}

export function fieldReport(fields: FieldDef[], data: CustomRecord, sourceText: string): FieldReport[] {
  const problems = checkFields(fields, data, sourceText);
  return fields.map((f) => {
    const v = data[f.name]?.value;
    const empty = v === null || v === undefined || (Array.isArray(v) && v.length === 0) || (typeof v === "string" && v.trim() === "");
    const p = problems.get(f.name) ?? [];
    const status: FieldStatus = p.length ? "invalid" : empty ? (f.required ? "missing" : "empty") : "ok";
    return { name: f.name, required: f.required, status, problems: p };
  });
}

/** An extraction spec from field definitions (a built-in template or a request's own fields). */
export function buildFieldSpec(name: string, description: string, input: unknown): ExtractionSpec<z.ZodType> & { fields: FieldDef[] } {
  const parsed = FieldDefs.safeParse(input);
  if (!parsed.success) {
    throw new AppError("INPUT", `Invalid field definitions: ${parsed.error.issues.map((i) => `${i.path.join(".") || "fields"}: ${i.message}`).join("; ")}`);
  }
  const fields = parsed.data;
  const list = fields
    .map((f) => `- ${f.name} (${f.type}${f.required ? ", required" : ""})${f.description ? `: ${f.description}` : ""}`)
    .join("\n");
  return {
    name,
    description,
    fields,
    schema: fieldsSchema(fields),
    instructions:
      `Extract these fields from the document:\n${list}\n` +
      "For each field give the value and an exact quote from the document that states it, copied word for word. " +
      "If the document does not state a field, set both value and evidence to null. Never guess or infer a value, even for required fields.",
    validate(data, sourceText) {
      return [...checkFields(fields, data as CustomRecord, sourceText)].flatMap(([field, ps]) => ps.map((p) => `${field}: ${p}`));
    },
    report(data, sourceText) {
      return fieldReport(fields, data as CustomRecord, sourceText);
    },
  };
}
