/** Generates the fictional studio's PDF and Word files for evals/clients/_example-studio. Run: npx tsx scripts/make-studio-docs.ts */
import { writeFile } from "node:fs/promises";
import { makeDocx, makePdf } from "../test/fixtures/docgen";

const dir = "evals/clients/_example-studio/docs";

const terms = makePdf(
  [
    [
      "Terms of Service",
      "Brightfield Studio. Effective date: 1 January 2026.",
      "These terms apply to every website project unless a signed proposal says otherwise.",
      "Payment",
      "A deposit of 50% of the project price is due before work starts. The remaining 50%",
      "is due at launch. Invoices are payable within 14 days of the invoice date.",
      "Late payments are charged interest of 1% per month.",
      "Delays",
      "If the client does not provide content or feedback for more than 30 days, the project",
      "is paused. Restarting a paused project costs a fee of 300 EUR.",
    ],
    [
      "Ownership",
      "The client owns the website design and code once the final invoice has been paid.",
      "Until then, Brightfield Studio keeps the rights to all work.",
      "Warranty",
      "We fix bugs reported within 30 days of launch free of charge.",
      "Ending the agreement",
      "Either party may end a project with 14 days' written notice. Work done up to that date",
      "is billed at the hourly rate. Questions about these terms: hello@brightfield.example.",
    ],
  ],
  "Terms of Service",
);

const maintenance = makeDocx([
  { heading: 1, text: "Maintenance Plans" },
  { text: "After launch, Brightfield Studio can look after your website on a monthly plan." },
  { heading: 2, text: "Care Basic" },
  { text: "90 EUR per month. Software updates, uptime monitoring, and 1 hour of content changes per month." },
  { text: "We respond to support requests within 2 business days." },
  { heading: 2, text: "Care Plus" },
  { text: "220 EUR per month. Everything in Care Basic, and 3 hours of changes per month." },
  { text: "We respond to support requests within 4 business hours." },
  { heading: 2, text: "Backups" },
  { text: "On both plans we back up your site every day and keep each backup for 30 days." },
  { heading: 2, text: "Unused hours" },
  { text: "Unused hours do not carry over to the next month. Changes beyond the included hours are billed at the hourly rate." },
]);

await writeFile(`${dir}/terms-of-service.pdf`, terms);
await writeFile(`${dir}/maintenance-plans.docx`, maintenance);
console.log("Wrote terms-of-service.pdf and maintenance-plans.docx");
