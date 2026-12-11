import { z } from "zod";
import { canonicalForMatch } from "../ingest/normalize";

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
  /** Returns human-readable problems; empty array = valid. */
  validate(data: z.infer<S>, sourceText: string): string[];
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

// Registry: add specs here (invoice, support ticket, contract clause...) without touching the engine.
export const extractionSpecs = { policy: policySpec } as const;
export type ExtractionKind = keyof typeof extractionSpecs;
