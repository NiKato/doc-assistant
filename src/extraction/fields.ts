/**
 * Configurable extraction: describe the fields you want, get a spec the extraction engine can run.
 *
 * Every field comes back as { value, evidence }: the value, and a quote copied word for word from the
 * document that states it. Validation, in code:
 *   - shape: types are enforced while the model writes its output (structured output);
 *   - format: dates must be real YYYY-MM-DD dates, emails valid and present in the document;
 *   - evidence: every quote must appear in the document, and a number or a date must appear in its own quote;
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
  type: FieldDef["type"];
  required: boolean;
  /** ok: value with verified evidence · missing: required but not found · empty: optional, not found · invalid: see problems */
  status: FieldStatus;
  problems: string[];
  /** The quote is in the document, but doesn't state this text in these words: reworded, or wrong. A person should compare. */
  compare?: true;
  /** For an empty date or email field: those the document has and no field uses. The model may have missed one. */
  seen?: string[];
  /** Set when a person decided this value (review.ts); `was` is what the model had, if they changed it. */
  person?: "confirmed" | "corrected";
  was?: unknown;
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

/**
 * Quotes that are right but badly wrapped. Nothing here can make a wrong quote pass:
 *   - quotation marks around a quote, or the <document> tag the prompt puts around the text, are dropped only if what's inside them is in the document and the whole isn't;
 *   - a list item whose own quote is missing, wrong or about something else gets another item's, only if that quote is in
 *     the document and contains the item itself ("between A and B" states both A and B);
 *   - a currency code without a quote gets another field's, on the same terms: the amount states it ("Total EUR 50").
 */
export function tidyQuotes(fields: FieldDef[], data: CustomRecord, sourceText: string): CustomRecord {
  const src = canonicalForMatch(sourceText);
  const inDoc = (q: string) => q.trim() !== "" && src.includes(canonicalForMatch(q));
  const unwrap = (q: string) => {
    if (inDoc(q)) return q;
    const inner = q.replace(/^\s*["']?<document>|<\/document>["']?\s*$/g, "").trim().replace(/^["'“”„‘’«»]+|["'“”„‘’«»]+$/gu, "").trim();
    return inDoc(inner) ? inner : q;
  };
  const out: CustomRecord = { ...data };
  for (const f of fields) {
    const fv = data[f.name];
    if (!fv) continue;
    if (typeof fv.evidence === "string") {
      // "# Title" is how Markdown writes a heading, not part of the title.
      const value = f.type === "string" && typeof fv.value === "string" ? fv.value.replace(/^#{1,6}\s+/, "") : fv.value;
      out[f.name] = { value, evidence: unwrap(fv.evidence) };
    } else if (Array.isArray(fv.evidence) && Array.isArray(fv.value)) {
      const quotes = fv.evidence.map(unwrap);
      const real = quotes.filter(inDoc);
      const evidence = (fv.value as string[]).map((item, i) => {
        const own = quotes[i];
        const names = (q: string) => item.trim() !== "" && canonicalForMatch(q).includes(canonicalForMatch(item));
        if (own !== undefined && inDoc(own) && names(own)) return own;
        const shared = real.find(names);
        return shared ?? own;
      });
      // Only when every item has one: otherwise the count check should see what the model really gave.
      out[f.name] = { ...fv, evidence: quotes.length <= evidence.length && evidence.every((q) => q !== undefined) ? (evidence as string[]) : quotes };
    }
  }
  for (const f of fields) {
    const fv = out[f.name];
    if (f.type !== "string" || typeof fv?.value !== "string" || !/^[A-Z]{3}$/.test(fv.value) || fv.evidence) continue;
    const code = fv.value;
    const shared = fields.map((x) => out[x.name]?.evidence).find((q): q is string => typeof q === "string" && inDoc(q) && textInQuote(code, q));
    if (shared) out[f.name] = { ...fv, evidence: shared };
  }
  return out;
}

const MONTH_LANGUAGES = ["en-US", "en-GB", "de", "de-AT", "fr", "es", "it", "nl", "pt", "pl", "cs", "sl", "hr", "sv", "da", "nb", "fi"];
const words = (s: string) => s.toLowerCase().normalize("NFC").split(/[^\p{L}]+/u).filter(Boolean);

/** The month's names as they stand in a date, long and short, in the languages above. */
const monthNames = Array.from({ length: 12 }, (_, m) => {
  const day = new Date(Date.UTC(2026, m, 15));
  const names = MONTH_LANGUAGES.flatMap((lang) =>
    (["long", "short"] as const).flatMap((month) =>
      new Intl.DateTimeFormat(lang, { day: "numeric", month, timeZone: "UTC" }).formatToParts(day).filter((p) => p.type === "month").flatMap((p) => words(p.value)),
    ),
  );
  return new Set(names);
});

/**
 * Does the quote state this YYYY-MM-DD date: its year, month and day? A real quote is not enough. "Payable within
 * 21 days of the invoice date" is in the document, but a due date given with it was worked out or made up.
 */
export function dateInQuote(date: string, quote: string): boolean {
  if (digits(quote).includes(digits(date))) return true;
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const numbers = (quote.match(/\d+/g) ?? []).map(Number);
  // Each number counts once: "3 2026" is not 3 March.
  const take = (n: number) => {
    const i = numbers.indexOf(n);
    if (i >= 0) numbers.splice(i, 1);
    return i >= 0;
  };
  const named = words(quote).some((w) => monthNames[month - 1]!.has(w));
  return (take(year) || take(year % 100)) && take(day) && (named || take(month));
}

const DATE_LIKE = /\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{4}|\d{1,2}(?:st|nd|rd|th|er|\.)?\s+(?:de\s+)?(\p{L}{3,})\.?,?\s+(?:de\s+)?\d{4}|(\p{L}{3,})\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}/gu;
const EMAIL_LIKE = /[\p{L}\d._%+-]+@[\p{L}\d-]+(?:\.[\p{L}\d-]+)+/gu;
const isMonth = (w: string) => monthNames.some((names) => names.has(w.toLowerCase()));

/** Full dates and email addresses in the document, as written, that none of the record's values uses. At most five. */
function unused(type: "date" | "email", fields: FieldDef[], data: CustomRecord, sourceText: string): string[] {
  const used = fields.filter((f) => f.type === type).map((f) => data[f.name]?.value).filter((v): v is string => typeof v === "string" && v !== "");
  const all =
    type === "email"
      ? (sourceText.match(EMAIL_LIKE) ?? [])
      : [...sourceText.matchAll(DATE_LIKE)].filter((m) => !(m[1] ?? m[2]) || isMonth((m[1] ?? m[2])!)).map((m) => m[0]);
  const free = all.filter((x) => !used.some((v) => (type === "email" ? v.toLowerCase() === x.toLowerCase() : ISO_DATE.test(v) && dateInQuote(v, x))));
  return [...new Set(free.map((x) => x.replace(/\s+/g, " ")))].slice(0, 5);
}

/** Why a value doesn't fit its field's type, or null. */
export function typeProblem(type: FieldDef["type"], v: unknown): string | null {
  switch (type) {
    case "number":
      return typeof v === "number" && Number.isFinite(v) ? null : "must be a number";
    case "boolean":
      return typeof v === "boolean" ? null : "must be true or false";
    case "list":
      return Array.isArray(v) && v.every((x) => typeof x === "string") ? null : "must be a list of texts";
    case "date":
      return typeof v === "string" && isRealDate(v) ? null : `"${String(v)}" is not a valid YYYY-MM-DD date`;
    case "email":
      return typeof v === "string" && EMAIL.test(v) ? null : `"${String(v)}" is not a valid email`;
    case "string":
      return typeof v === "string" ? null : "must be text";
  }
}

function isRealDate(v: string): boolean {
  const d = new Date(`${v}T00:00:00Z`);
  return ISO_DATE.test(v) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const numberInQuote = (v: number, quote: string) => {
  const whole = digits(String(Math.trunc(Math.abs(v))));
  return !whole || digits(quote).includes(whole);
};

/** Does this one quote state the value? Lists and yes/no answers can't be told this way: false. */
export function quoteStates(type: FieldDef["type"], v: unknown, quote: unknown): boolean {
  if (typeof quote !== "string" || !quote.trim()) return false;
  if (type === "number") return numberInQuote(v as number, quote);
  if (type === "date") return dateInQuote(v as string, quote);
  return (type === "string" || type === "email") && textInQuote(v as string, quote);
}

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
      if (f.type === "date" && typeof v === "string" && !isRealDate(v)) problems.push(`"${v}" is not a valid YYYY-MM-DD date`);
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
          if (!numberInQuote(v, ev)) problems.push(`${v} does not appear in its evidence quote`);
        } else if (f.type === "date" && typeof v === "string" && ISO_DATE.test(v) && !dateInQuote(v, ev)) {
          problems.push(`the date ${v} is not stated in its evidence quote`);
        }
      }
    }
    if (problems.length) out.set(f.name, problems);
  }
  return out;
}

const CURRENCY_SIGNS: Record<string, string> = { "€": "eur", "$": "usd", "£": "gbp", "¥": "jpy" };
const terms = (s: string) => canonicalForMatch(s).replace(/[€$£¥]/g, (c) => ` ${CURRENCY_SIGNS[c]} `).match(/\p{L}+|\d+/gu) ?? [];

/** Are the value's words and numbers in its quote? Endings may differ ("month", "months"); one- and two-letter words don't count. */
export function textInQuote(value: string, quote: string): boolean {
  if (canonicalForMatch(quote).includes(canonicalForMatch(value))) return true;
  const there = terms(quote);
  const same = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 4 && Math.abs(a.length - b.length) <= 2 && (a.startsWith(b) || b.startsWith(a)));
  return terms(value).every((t) => (/^\p{L}{1,2}$/u.test(t) ? true : there.some((x) => same(t, x))));
}

function needsCompare(f: FieldDef, fv: FieldValue): boolean {
  if (f.type === "list") return (fv.value as string[]).some((item, i) => !textInQuote(item, (fv.evidence as string[])[i] ?? ""));
  return (f.type === "string" || f.type === "email") && !textInQuote(fv.value as string, fv.evidence as string);
}

export function fieldReport(fields: FieldDef[], data: CustomRecord, sourceText: string): FieldReport[] {
  const problems = checkFields(fields, data, sourceText);
  return fields.map((f) => {
    const v = data[f.name]?.value;
    const empty = v === null || v === undefined || (Array.isArray(v) && v.length === 0) || (typeof v === "string" && v.trim() === "");
    const p = problems.get(f.name) ?? [];
    const status: FieldStatus = p.length ? "invalid" : empty ? (f.required ? "missing" : "empty") : "ok";
    const seen = (status === "missing" || status === "empty") && (f.type === "date" || f.type === "email") ? unused(f.type, fields, data, sourceText) : [];
    return { name: f.name, type: f.type, required: f.required, status, problems: p, ...(seen.length ? { seen } : {}), ...(status === "ok" && needsCompare(f, data[f.name]!) ? { compare: true as const } : {}) };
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
    tidy(data, sourceText) {
      return tidyQuotes(fields, data as CustomRecord, sourceText);
    },
    validate(data, sourceText) {
      return [...checkFields(fields, data as CustomRecord, sourceText)].flatMap(([field, ps]) => ps.map((p) => `${field}: ${p}`));
    },
    report(data, sourceText) {
      return fieldReport(fields, data as CustomRecord, sourceText);
    },
    failing(data, sourceText) {
      const bad = checkFields(fields, data as CustomRecord, sourceText);
      const some = fields.filter((f) => bad.has(f.name));
      return some.length && some.length < fields.length ? { names: some.map((f) => f.name), schema: fieldsSchema(some) } : null;
    },
  };
}
