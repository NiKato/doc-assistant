/**
 * Built-in field templates. Each is plain field definitions, the same format a request can send as
 * `kind=custom`, so a client's own record type starts as a copy of one of these.
 */
import type { FieldDef } from "./fields";

type Template = { description: string; fields: Partial<FieldDef>[] };

export const templates = {
  contract: {
    description: "Key terms of a contract or service agreement: parties, dates, money, notice.",
    fields: [
      { name: "title", type: "string", required: true, description: "The agreement's title as written." },
      { name: "parties", type: "list", required: true, description: "The organizations or people who are parties to the agreement." },
      { name: "effective_date", type: "date", required: true, description: "When the agreement takes effect." },
      { name: "end_date", type: "date", description: "When it ends, if a fixed date is stated." },
      { name: "total_amount", type: "number", description: "Total price or contract value, as a number." },
      { name: "currency", type: "string", description: "Currency of the amounts, e.g. EUR." },
      { name: "payment_terms", type: "string", description: "When payments are due, e.g. 'within 14 days of the invoice date'." },
      { name: "notice_period", type: "string", description: "Notice needed to end the agreement, as written." },
      { name: "auto_renewal", type: "boolean", description: "true only if the document says it renews automatically." },
      { name: "contact_email", type: "email", description: "Contact email for the agreement." },
    ],
  },
  invoice: {
    description: "An invoice: who, what, how much, when due.",
    fields: [
      { name: "invoice_number", type: "string", required: true },
      { name: "issuer", type: "string", required: true, description: "Who sent the invoice." },
      { name: "customer", type: "string", required: true, description: "Who is billed." },
      { name: "issue_date", type: "date", required: true },
      { name: "due_date", type: "date" },
      { name: "total_amount", type: "number", required: true, description: "Total to pay, including tax." },
      { name: "currency", type: "string" },
    ],
  },
} satisfies Record<string, Template>;
