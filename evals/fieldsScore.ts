/** Scores a field-based record (contract, invoice, custom) against hand-written values, field by field. */
import { dateInQuote, type CustomRecord, type FieldDef, type FieldReport } from "../src/extraction/fields";
import { canonicalForMatch } from "../src/ingest/normalize";

export interface GoldRecord {
  file: string;
  kind: "contract" | "invoice";
  /**
   * Per field: the value, null if the document doesn't state it, or an array: all items for a list field, acceptable
   * alternatives for any other. Text counts as right if it contains the expected words.
   */
  expect: Record<string, unknown>;
}

/**
 * right    the expected value, or rightly empty
 * missed   the document states it, the record is empty (`pointed`: but the field lists it among the unused ones)
 * caught   a wrong value that is marked: check failed, or compare
 * slipped  a wrong value shown as checked: the one that must not happen
 */
export type Outcome = "right" | "missed" | "caught" | "slipped";
export interface FieldScore {
  file: string;
  field: string;
  outcome: Outcome;
  /** A right value that is marked all the same, so someone looks at it for nothing. */
  falseAlarm: boolean;
  pointed: boolean;
  got: unknown;
}

const has = (text: string, part: string) => canonicalForMatch(text).includes(canonicalForMatch(part));
const equals = (got: unknown, want: unknown) => (typeof got === "string" && typeof want === "string" ? has(got, want) : got === want);

const states = (seen: string, want: unknown) => [want].flat().some((w) => typeof w === "string" && (/^\d{4}-\d{2}-\d{2}$/.test(w) ? dateInQuote(w, seen) : has(seen, w)));

function isRight(type: FieldDef["type"], got: unknown, want: unknown): boolean {
  if (type === "list" && Array.isArray(want)) {
    return Array.isArray(got) && got.length === want.length && want.every((w) => got.some((g) => equals(g, w)));
  }
  return (Array.isArray(want) ? want : [want]).some((w) => equals(got, w));
}

export function scoreFields(gold: GoldRecord, fields: FieldDef[], data: CustomRecord, report: FieldReport[]): FieldScore[] {
  return fields.map((f) => {
    if (!(f.name in gold.expect)) throw new Error(`${gold.file}: no expected value for ${f.name}`);
    const r = report.find((x) => x.name === f.name)!;
    const empty = r.status === "missing" || r.status === "empty";
    const got = empty ? null : data[f.name]!.value;
    const marked = r.status === "invalid" || !!r.compare;
    const right = isRight(f.type, got, gold.expect[f.name]);
    return { file: gold.file, field: f.name, got, outcome: right ? "right" : empty ? "missed" : marked ? "caught" : "slipped", falseAlarm: right && marked, pointed: !right && empty && (r.seen ?? []).some((x) => states(x, gold.expect[f.name])) };
  });
}
