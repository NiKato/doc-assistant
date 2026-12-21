import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegisterRun } from "../server/registerRun";
import { parseDocument } from "../src/ingest/loaders";
import { kindOf } from "../src/register/duties";
import { withAdminKey } from "../server/adminKey";
import { applyDecisions } from "../src/register/review";
import { buildEntry, needsReading, ObligationRegister, registerToCsv, type RegisterDocument } from "../src/register/register";

const DOC = parseDocument(
  `# Expense Policy

Owned by Finance.

## Receipts

Receipts must be submitted within 30 days of the trip. Keep the originals.

## Alcohol

Alcohol is not reimbursable.

## Questions

Ask the travel desk.`,
  "policies/expense.md",
  "markdown",
);
const ob = (requirement: string, evidence: string, deadline: string | null = null) => ({ requirement, evidence, deadline });
const entry = (obligations: ReturnType<typeof ob>[], owner: string | null = "Finance", sha256 = "h1") =>
  buildEntry(
    DOC,
    { status: "ok", attempts: 1, traceId: "t", data: { title: "x", owner_team: owner, effective_date: null, applies_to: [], obligations, contact_email: null } },
    { sha256, model: "m" },
  );

describe("register entries", () => {
  it("keeps each line whose quote is in the document, with its section, and sets the others aside", () => {
    const e = entry([
      ob("Submit receipts", "Receipts must be submitted within 30 days of the trip.", "within 30 days of the trip"),
      ob("Book through the portal", "All trips must be booked through the portal."),
      ob("Keep", "Keep"),
    ]);
    expect(e.lines).toEqual([
      { requirement: "Submit receipts", kind: "duty", deadline: "within 30 days of the trip", quote: "Receipts must be submitted within 30 days of the trip.", section: "Receipts", flags: [] },
    ]);
    expect(e.rejected.map((r) => r.requirement)).toEqual(["Book through the portal", "Keep"]);
  });

  it("flags a deadline, number or \"not\" that the line's own quote doesn't contain", () => {
    const e = entry([
      ob("Submit receipts", "Receipts must be submitted", "within 30 days"),
      ob("Keep originals for 7 years", "Keep the originals."),
      ob("Do not lose originals", "Keep the originals."),
      ob("Alcohol is not paid", "Alcohol is not reimbursable."),
    ]);
    expect(e.lines.map((l) => l.flags.map((f) => f.reason))).toEqual([["deadline"], ["number"], ["negation"], []]);
  });

  it("names the sections nothing came from, drops repeats, and shows an owner only if the document names it", () => {
    const line = ob("No alcohol", "Alcohol is not reimbursable.");
    const e = entry([line, line], "People Team");
    expect(e.lines).toHaveLength(1);
    expect(e.sectionsWithout).toEqual(expect.arrayContaining(["Questions"]));
    expect(e.sectionsWithout).not.toContain("Alcohol");
    expect(e.owner).toBeNull();
    expect(entry([]).owner).toBe("Finance");
  });
});

describe("duty checks", () => {
  it("lists duty sentences no line quotes, also inside a section that gave a line", () => {
    const doc = parseDocument(
      `# Guide

## Accounts

You must enable two-factor
authentication within 24 hours. Accounts are personal.

- Use the password manager for all passwords.
- Never share accounts.

## Payment

Terms are 45 days from invoice receipt.

## Welcome

We are glad you are here.`,
      "guide.md",
      "markdown",
    );
    const read = (quotes: string[]) =>
      buildEntry(
        doc,
        { status: "ok", attempts: 1, traceId: "t", data: { title: "x", owner_team: null, effective_date: null, applies_to: [], obligations: quotes.map((q) => ob(q, q)), contact_email: null } },
        { sha256: "h", model: "m" },
      );
    const e = read(["You must enable two-factor authentication within 24 hours."]);
    expect(e.uncovered).toEqual([
      { sentence: "Use the password manager for all passwords.", section: "Accounts" },
      { sentence: "Never share accounts.", section: "Accounts" },
      { sentence: "Terms are 45 days from invoice receipt.", section: "Payment" },
    ]);
    expect(e.sectionsWithout).toEqual(["Welcome"]); // Payment is already named by its sentence
    // Quoting part of a sentence covers it; a rejected line covers nothing.
    expect(read(["enable two-factor authentication", "Never share accounts, ever"]).uncovered.map((u) => u.sentence)).toEqual([
      "Use the password manager for all passwords.",
      "Never share accounts.",
      "Terms are 45 days from invoice receipt.",
    ]);
  });

  it("calls a line a permission only if its quote binds nobody", () => {
    expect(kindOf("Employees may book premium economy.")).toBe("permission");
    expect(kindOf("Employees receive 22 days of vacation.")).toBe("permission");
    for (const q of ["Visitors may not enter alone.", "You may only use approved tools.", "Days may be carried over but must be used by March 31.", "Lock your screen."]) {
      expect(kindOf(q), q).toBe("duty");
    }
  });
});

describe("saved register", () => {
  let dir: string;
  beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "register-"))));
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("survives a restart and reports changed, unread and data files", async () => {
    const path = join(dir, "sub", "obligations.json");
    await new ObligationRegister(path).put(entry([ob("No alcohol", "Alcohol is not reimbursable.")]));
    const reopened = new ObligationRegister(path);
    const file = (source: string, sha256: string) => ({ source, title: source, sha256 });
    const view = await reopened.view([file("policies/expense.md", "h1"), file("new.md", "x"), file("offices.csv", "y")]);
    expect(view.map((d) => [d.state, needsReading(d)])).toEqual([["current", false], ["unread", true], ["unread", false]]);
    expect((await reopened.view([file("policies/expense.md", "h2")]))[0]).toMatchObject({ state: "changed", lines: [{ requirement: "No alcohol" }] });
    await reopened.remove("policies/expense.md");
    expect(await readFile(path, "utf8")).not.toContain("alcohol");
  });

  it("refuses to replace a damaged file with an empty register", async () => {
    const path = join(dir, "obligations.json");
    await writeFile(path, "{broken");
    await expect(new ObligationRegister(path).put(entry([]))).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("{broken");
  });

  it("exports to CSV with the checks, safe to open in a spreadsheet", () => {
    const e = entry([ob("=HYPERLINK(1)", "Receipts must be submitted", "within 30 days")]);
    const csv = registerToCsv([{ ...e, ...applyDecisions(e, []), state: "changed", byDefault: true }]);
    expect(csv).toContain("'=HYPERLINK(1)");
    expect(csv).toContain("deadline not in the quote: within 30 days");
    expect(csv.split("\r\n")[1]).toMatch(/,yes,/);
    expect(csv.split("\r\n")[2]).toContain("no line yet,,,Keep the originals."); // what the AI passed over is in the file too
  });
});

describe("people's decisions", () => {
  let dir: string;
  let reg: ObligationRegister;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "register-"));
    reg = new ObligationRegister(join(dir, "obligations.json"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const SRC = "policies/expense.md";
  const look = async (r = reg) => (await r.view([{ source: SRC, title: "x", sha256: "h1" }]))[0]!;
  const RECEIPTS = ob("Submit receipts", "Receipts must be submitted within 30 days of the trip.", "within 30 days");

  it("confirms and corrects a line, and keeps it through a restart and a reworded re-read", async () => {
    await reg.put(entry([RECEIPTS]), DOC);
    const { id } = (await look()).lines![0]!;
    await reg.review(SRC, id, { verdict: "confirmed", requirement: "Travellers submit receipts", deadline: "within 30 days of the trip" }, "anna");
    const reopened = new ObligationRegister(join(dir, "obligations.json"));
    await reopened.put(entry([ob("Hand in receipts", "Receipts must be submitted within 30 days")]), DOC);
    expect((await look(reopened)).lines).toMatchObject([{ id, requirement: "Travellers submit receipts", deadline: "within 30 days of the trip", found: true, flags: [], checked: { by: "anna" } }]);
    // The AI misses it altogether: a line a person confirmed stays, and its sentence is not reported as open.
    await reopened.put(entry([]), DOC);
    const d = await look(reopened);
    expect(d.lines).toHaveLength(1);
    expect(d.uncovered!.map((u) => u.sentence)).toEqual(["Keep the originals."]);
  });

  it("warns when the document no longer contains a confirmed quote", async () => {
    await reg.put(entry([RECEIPTS]), DOC);
    await reg.review(SRC, (await look()).lines![0]!.id, { verdict: "confirmed" }, "anna");
    const changed = { ...DOC, sections: DOC.sections.map((s) => ({ ...s, text: s.text.replace("30 days", "14 days") })) };
    await reg.put(buildEntry(changed, { status: "error", code: "LLM_API", message: "down", attempts: 1, traceId: "t" }, { sha256: "h1", model: "m" }), changed);
    expect((await look()).lines![0]!.found).toBe(true); // a failed read proves nothing
    await reg.put(entry([]), changed);
    const d = await look();
    expect(d.lines).toMatchObject([{ requirement: "Submit receipts", found: false }]);
    expect(registerToCsv([d])).toContain("quote no longer in the document");
  });

  it("adds a missed duty from its sentence, closes a sentence that is none, and undoes both", async () => {
    await reg.put(entry([RECEIPTS]), DOC);
    const { id } = (await look()).uncovered!.find((u) => u.sentence === "Keep the originals.")!;
    await reg.review(SRC, id, { verdict: "confirmed", requirement: "Keep original receipts" }, "anna");
    let d = await look();
    expect(d.lines!.at(-1)).toMatchObject({ requirement: "Keep original receipts", quote: "Keep the originals.", section: "Receipts", kind: "duty", checked: { by: "anna" } });
    expect(d.uncovered).toEqual([]);
    await reg.undo(SRC, id);
    await reg.review(SRC, id, { verdict: "removed" }, "anna");
    d = await look();
    expect([d.lines!.length, d.uncovered, d.removed]).toMatchObject([1, [], [{ id, text: "Keep the originals.", by: "anna" }]]);
    await reg.undo(SRC, id);
    expect((await look()).uncovered).toHaveLength(1);
  });

  it("never hides another duty that shares a removed line's quote", async () => {
    const both = "Receipts must be submitted within 30 days of the trip.";
    await reg.put(entry([ob("Submit receipts", both), ob("Do it in 30 days", both)]), DOC);
    await reg.review(SRC, (await look()).lines![0]!.id, { verdict: "removed" }, "anna");
    expect((await look()).lines!.map((l) => l.requirement)).toEqual(["Do it in 30 days"]);
    // Both reworded: which one was removed can't be told, so both are shown.
    await reg.put(entry([ob("Hand in receipts", both), ob("30 days for receipts", both)]), DOC);
    expect((await look()).lines).toHaveLength(2);
    // Not read as a line at all: the sentence is open again.
    await reg.put(entry([]), DOC);
    expect((await look()).uncovered!.map((u) => u.sentence)).toContain(both);
  });

  it("refuses unknown lines, and forgets decisions with their document", async () => {
    await reg.put(entry([RECEIPTS]), DOC);
    await expect(reg.review(SRC, "nope", { verdict: "confirmed" }, "anna")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(reg.undo(SRC, "nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await reg.review(SRC, (await look()).lines![0]!.id, { verdict: "confirmed" }, "anna");
    await reg.remove(SRC);
    expect(await readFile(join(dir, "obligations.json"), "utf8")).not.toContain("receipts");
  });
});

describe("setup", () => {
  it("adds an admin key once, in its place, and leaves the rest of the file alone", () => {
    const first = withAdminKey("A=1\n# admin\nADMIN_API_KEYS=\nB=2\n");
    expect(first).toMatchObject({ created: true });
    expect(first.key).toMatch(/^[0-9a-f]{40}$/);
    expect(first.text).toBe(`A=1\n# admin\nADMIN_API_KEYS=admin:${first.key}\nB=2\n`);
    expect(withAdminKey(first.text)).toEqual({ text: first.text, key: first.key, created: false });
    expect(withAdminKey("A=1").text).toMatch(/^A=1\nADMIN_API_KEYS=admin:[0-9a-f]{40}\n$/);
  });
});

describe("reading run", () => {
  const doc = (source: string, state: RegisterDocument["state"] = "unread"): RegisterDocument => ({ source, title: source, state, byDefault: true });
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(ok()).toBe(true);
  };

  it("reads new and changed documents one by one, waits when the model is busy, and goes on after a failure", async () => {
    const seen: string[] = [];
    let busy = 2;
    const run = new RegisterRun(
      {
        obligations: async () => [doc("a"), doc("b", "current"), doc("c", "changed")],
        readObligations: async (s) => {
          seen.push(s);
          if (s === "a") throw new Error("corrupt PDF");
          return entry([]);
        },
      },
      async (fn) => {
        if (busy-- > 0) throw Object.assign(new Error("busy"), { code: "BUSY" });
        return fn();
      },
      1,
    );
    await run.start(undefined, "ops");
    await expect(run.start(undefined, "ops")).rejects.toThrow(/already being read/);
    await until(() => run.state!.status === "finished");
    expect(seen).toEqual(["a", "c"]);
    expect(run.state).toMatchObject({ done: 2, total: 2, failures: [{ source: "a", message: "corrupt PDF" }] });
  });

  it("stops after the current document", async () => {
    let release!: () => void;
    const seen: string[] = [];
    const run = new RegisterRun(
      { obligations: async () => [doc("a"), doc("b")], readObligations: async (s) => (seen.push(s), await new Promise<void>((r) => (release = r)), entry([])) },
      (fn) => fn(),
    );
    await run.start(undefined, "ops");
    await until(() => seen.length === 1);
    run.stop();
    release();
    await until(() => run.state!.status === "stopped");
    expect(seen).toEqual(["a"]);
  });
});
