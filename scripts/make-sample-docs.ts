/** Generates the sample PDF and Word files in data/docs (fictional company). Run: npx tsx scripts/make-sample-docs.ts */
import { writeFile } from "node:fs/promises";
import { makeDocx, makePdf } from "../test/fixtures/docgen";

const equipmentPdf = makePdf(
  [
    [
      "Equipment and Device Policy",
      "Owned by IT Operations. Effective date: 1 March 2026.",
      "Applies to all employees and long-term contractors.",
      "Laptops",
      "Every employee receives a company laptop. Laptops are refreshed every three",
      "years, or earlier if a repair would cost more than half the price of a new device.",
      "Employees must keep the operating system up to date and must not disable disk encrypt-",
      "ion on company devices.",
    ],
    [
      "Accessories",
      "Employees may expense one external monitor, up to 250 EUR, once every three",
      "years. Headsets and keyboards are reimbursed up to 80 EUR each.",
      "Leaving the company",
      "All equipment must be returned within 10 working days of your last working day.",
      "Questions about this policy: it-ops@halden.example.",
    ],
  ],
  "Equipment and Device Policy",
);

const onboardingDocx = makeDocx([
  { heading: 1, text: "Onboarding Guide" },
  { text: "This guide covers your first weeks at Halden Robotics." },
  { heading: 2, text: "Before your first day" },
  { text: "Your manager assigns you an onboarding buddy before your first day." },
  { heading: 2, text: "Accounts and security" },
  { text: "You must enable two-factor authentication within 24 hours of receiving your accounts." },
  { bullet: "Use the company password manager for all work passwords." },
  { bullet: "Never share accounts, even with your own team." },
  { heading: 2, text: "Probation" },
  { text: "The probation period is 3 months. Your manager schedules a review in your tenth week." },
]);

await writeFile("data/docs/policies/equipment-policy.pdf", equipmentPdf);
await writeFile("data/docs/handbook/onboarding.docx", onboardingDocx);
console.log("Wrote data/docs/policies/equipment-policy.pdf and data/docs/handbook/onboarding.docx");
