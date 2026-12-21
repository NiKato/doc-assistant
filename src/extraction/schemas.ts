import { z } from "zod";
import { AppError } from "../errors";
import { canonicalForMatch } from "../ingest/normalize";
import { buildFieldSpec, type FieldReport } from "./fields";
import { templates } from "./templates";

/**
 * An extraction spec = JSON-shape schema (enforced by structured outputs during
 * decoding) + semantic validation (enforced in code, fed back to the model on retry).
 * The split matters: grammars guarantee shape, not truth.
 */
export interface ExtractionSpec<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  instructions: string;
  /** Settles in code what needs no second model call (quotes in extra quotation marks). Runs before `validate`. */
  tidy?(data: z.infer<S>, sourceText: string): z.infer<S>;
  /** Returns human-readable problems; empty array = valid. */
  validate(data: z.infer<S>, sourceText: string): string[];
  /** Per-field outcome for the final record (field-based specs). Lets missing required fields be reported, not retried. */
  report?(data: z.infer<S>, sourceText: string): FieldReport[];
  /** Only the fields with problems, for the retry: the others passed their checks and are kept as they are. */
  failing?(data: z.infer<S>, sourceText: string): { names: string[]; schema: z.ZodType } | null;
}

export const PolicyRecord = z.object({
  title: z.string().describe("The policy's title as written."),
  owner_team: z.string().nullable().describe("Team or function that owns the policy, or null if not stated."),
  effective_date: z.string().nullable().describe("Date the policy takes effect, formatted YYYY-MM-DD, or null if not stated."),
  applies_to: z.array(z.string()).describe("Groups of people the policy covers."),
  obligations: z
    .array(
      z.object({
        requirement: z.string().describe("One concrete thing people must or must not do."),
        deadline: z.string().nullable().describe("Time limit for this requirement as written (e.g. 'within 30 days'), or null."),
        evidence: z.string().describe("An exact quote from the document that states this requirement."),
        who: z
          .string()
          .nullable()
          .describe("Who has to do it, copied from the evidence quote (e.g. 'New vendors'), or null if the quote names nobody."),
      }),
    )
    .describe("Concrete requirements. Skip general statements of intent."),
  contact_email: z.string().nullable().describe("Contact email for questions, or null if not stated."),
});
export type PolicyRecord = z.infer<typeof PolicyRecord>;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const policySpec: ExtractionSpec<typeof PolicyRecord> = {
  name: "policy",
  description: "Structured record of an internal policy: owner, effective date, scope, obligations.",
  schema: PolicyRecord,
  instructions:
    "Extract a structured record of the policy in the document. Use only what the document states; use null or an empty array for anything it does not state. Never invent dates, owners, or emails.",
  validate(data, sourceText) {
    const problems: string[] = [];
    const src = canonicalForMatch(sourceText);
    if (data.effective_date !== null) {
      const d = new Date(`${data.effective_date}T00:00:00Z`);
      if (!ISO_DATE.test(data.effective_date) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== data.effective_date) {
        problems.push(`effective_date "${data.effective_date}" is not a valid YYYY-MM-DD date.`);
      }
    }
    if (data.contact_email !== null) {
      if (!EMAIL.test(data.contact_email)) problems.push(`contact_email "${data.contact_email}" is not a valid email.`);
      else if (!src.includes(data.contact_email.toLowerCase()))
        problems.push(`contact_email "${data.contact_email}" does not appear in the document.`);
    }
    data.obligations.forEach((o, i) => {
      if (!src.includes(canonicalForMatch(o.evidence))) {
        problems.push(`obligations[${i}].evidence is not an exact quote from the document: "${o.evidence.slice(0, 80)}"`);
      }
    });
    return problems;
  },
};

// Registry: the policy spec (hand-written), plus field templates (src/extraction/templates.ts).
export const extractionSpecs = {
  policy: policySpec,
  contract: buildFieldSpec("contract", templates.contract.description, templates.contract.fields),
  invoice: buildFieldSpec("invoice", templates.invoice.description, templates.invoice.fields),
} as const;
export type ExtractionKind = keyof typeof extractionSpecs;

/** What the page and API list: each kind, what it's for, and its fields (null for the hand-written policy spec). */
export function describeKinds() {
  return [
    ...Object.entries(extractionSpecs).map(([kind, spec]) => ({
      kind,
      description: spec.description,
      fields: "fields" in spec ? spec.fields : null,
    })),
    { kind: "custom", description: "Your own fields: send them with the request.", fields: null },
  ];
}

/** A built-in kind, or `custom` with the request's own field definitions. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function resolveSpec(kind: unknown, fields?: unknown): ExtractionSpec<any> {
  if (kind === "custom") {
    if (fields === undefined) throw new AppError("INPUT", "kind=custom needs field definitions (fields).");
    return buildFieldSpec("custom", "Request-defined fields", fields);
  }
  if (typeof kind === "string" && Object.hasOwn(extractionSpecs, kind)) return extractionSpecs[kind as ExtractionKind];
  throw new AppError("INPUT", `kind must be one of: ${[...Object.keys(extractionSpecs), "custom"].join(", ")}`);
}
