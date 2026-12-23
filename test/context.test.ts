import { describe, expect, it } from "vitest";
import { quoteInContext } from "../src/qa/context";

const marked = (passage: string, quote: string) => {
  const c = quoteInContext(passage, quote);
  return c && `${c.cutBefore ? "…" : ""}${c.text.slice(0, c.start)}[${c.text.slice(c.start, c.end)}]${c.text.slice(c.end)}${c.cutAfter ? "…" : ""}`;
};

describe("a quote inside its paragraph", () => {
  it("shows the sentence next to it, but not the next paragraph", () => {
    expect(marked("Intro.\n\nHand in receipts within 14 days. Later than 90 days is not reimbursed.\n\nOther rule.", "Later than 90 days is not reimbursed."))
      .toBe("Hand in receipts within 14 days. [Later than 90 days is not reimbursed.]");
  });

  it("finds a quote whatever the case, spacing, quote marks, dashes and emphasis, and shows the document's own words", () => {
    expect(marked("You **must** ask the\nVP’s office – always.", 'must ask the vp\'s office - always')).toBe("You **[must** ask the\nVP’s office – always].");
    expect(marked("Price (net): 5.00 EUR? Yes.", "price (net): 5.00 EUR?")).toBe("[Price (net): 5.00 EUR?] Yes.");
  });

  it("shortens a long paragraph to whole sentences around the quote, and says so", () => {
    const many = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} is here.`);
    const c = quoteInContext(many.join(" "), "Sentence number 20 is here.")!;
    expect(c.text.length).toBeLessThanOrEqual(600);
    expect(c).toMatchObject({ cutBefore: true, cutAfter: true });
    expect(c.text).toMatch(/^Sentence number \d+ is here\. .*Sentence number 20 is here\. .* is here\.$/);
    expect(c.text.slice(c.start, c.end)).toBe("Sentence number 20 is here.");
  });

  it("never cuts the quote itself, and gives nothing if the words aren't there", () => {
    const long = `${"word ".repeat(200)}end.`;
    expect(quoteInContext(`Before. ${long} After.`, long)!.text).toContain(long);
    expect(quoteInContext("Only this.", "something else")).toBeUndefined();
    expect(quoteInContext("Only this.", " ")).toBeUndefined();
  });
});
