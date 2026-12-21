import type { ExtractionResult } from "./extract";

export interface BatchItem {
  file: string;
  result: ExtractionResult<unknown>;
}

type Scalar = string | number | boolean | null;

/**
 * Flatten extraction results to CSV rows for spreadsheets and imports. Works for any spec:
 * - scalar fields become columns; arrays of scalars are joined with "; "
 * - an array of objects (e.g. obligations) becomes one row per item, its fields prefixed
 *   ("obligations.requirement"); the record's other fields repeat on each row
 * - a field-based record ({value, evidence} per field) gives a column per field plus `<field>.evidence`
 * - every row starts with file, status and issues, so invalid and failed files stay visible
 */
export function extractionResultsToCsv(items: BatchItem[]): string {
  const rows: Record<string, Scalar>[] = [];
  for (const { file, result } of items) {
    const base: Record<string, Scalar> = {
      file,
      status: result.status,
      issues:
        result.status === "invalid"
          ? result.issues.join("; ")
          : result.status === "incomplete"
            ? `missing: ${result.missing.join(", ")}`
            : result.status === "error"
              ? `${result.code}: ${result.message}`
              : "",
    };
    const fields = result.status === "error" ? [] : (result.fields ?? []);
    const named = (words: string, some: typeof fields) => (some.length ? `${words}: ${some.map((f) => f.name).join(", ")}` : "");
    base["issues"] = [
      base["issues"],
      named("compare with the quote", fields.filter((f) => f.compare)),
      named("confirmed by a person", fields.filter((f) => f.person === "confirmed")),
      named("corrected by a person", fields.filter((f) => f.person === "corrected")),
    ].filter(Boolean).join("; ");
    if (result.status === "error" || !isPlainObject(result.data)) {
      rows.push(base);
      continue;
    }
    const nested: [string, Record<string, unknown>[]][] = [];
    for (const [key, value] of Object.entries(result.data)) {
      // A field-based record ({value, evidence} per field): the value as the column, the quote beside it.
      if (isPlainObject(value) && "value" in value && "evidence" in value && Object.keys(value).length === 2) {
        base[key] = toScalar(value["value"]);
        base[`${key}.evidence`] = toScalar(value["evidence"]);
        continue;
      }
      if (Array.isArray(value) && value.length > 0 && value.every(isPlainObject)) nested.push([key, value]);
      else base[key] = toScalar(value);
    }
    if (nested.length === 0) {
      rows.push(base);
      continue;
    }
    // One expanded list per row set; a second list (rare) is kept as JSON in its own column.
    const [[listKey, list], ...rest] = nested as [[string, Record<string, unknown>[]], ...[string, Record<string, unknown>[]][]];
    for (const [k, v] of rest) base[k] = JSON.stringify(v);
    for (const item of list) {
      const row = { ...base };
      for (const [k, v] of Object.entries(item)) row[`${listKey}.${k}`] = toScalar(v);
      rows.push(row);
    }
  }

  const columns: string[] = [];
  for (const row of rows) for (const k of Object.keys(row)) if (!columns.includes(k)) columns.push(k);
  return csvTable(columns, rows.map((r) => columns.map((c) => r[c] ?? "")));
}

export function csvTable(columns: string[], rows: Scalar[][]): string {
  return `${[columns, ...rows].map((cells) => cells.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toScalar(v: unknown): Scalar {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map((x) => (isPlainObject(x) || Array.isArray(x) ? JSON.stringify(x) : String(x))).join("; ");
  if (isPlainObject(v)) return JSON.stringify(v);
  return v as Scalar;
}

/** RFC 4180 quoting, plus a guard against spreadsheet formula injection from document text. */
function csvCell(v: Scalar): string {
  let s = v === null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
