import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegisterRun } from "../server/registerRun";
import { parseDocument } from "../src/ingest/loaders";
import { kindOf } from "../src/register/duties";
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
    const csv = registerToCsv([{ ...e, state: "changed", byDefault: true }]);
    expect(csv).toContain("'=HYPERLINK(1)");
    expect(csv).toContain("deadline not in the quote: within 30 days");
    expect(csv.split("\r\n")[1]).toMatch(/,yes,/);
    expect(csv.split("\r\n")[2]).toContain("no line yet,,,Keep the originals."); // what the AI passed over is in the file too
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
