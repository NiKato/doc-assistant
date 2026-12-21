/** Scores what the register holds for a document against a hand-written list of its duties. */
import { canonicalForMatch } from "../src/ingest/normalize";
import type { RegisterEntry } from "../src/register/register";

export interface GoldDuty {
  /** Words from the document that identify the duty. */
  says: string;
  /** Who the sentence names; null: it names nobody ("you" included). Left out: not scored, it could be read either way. */
  who?: string | null;
  deadline?: string | null;
}
export interface GoldDocument {
  file: string;
  duties: GoldDuty[];
}

export interface RegisterScore {
  file: string;
  duties: number;
  /** A line quotes the duty. */
  found: string[];
  /** No line, but its sentence is listed as one to check. */
  pointed: string[];
  missed: string[];
  /** Lines that quote no duty: `labelled` as permission or benefit, or not. */
  extra: { labelled: string[]; unlabelled: string[] };
  /** Real duties labelled as a permission. */
  mislabelled: string[];
  who: { right: number; of: number; wrong: string[] };
  deadline: { right: number; of: number; wrong: string[] };
}

const has = (text: string, part: string) => canonicalForMatch(text).includes(canonicalForMatch(part));
/** Same value, allowing one to be the longer wording ("Your manager" / "manager"). */
const same = (got: string | null, want: string | null) => (got === null || want === null ? got === want : has(got, want) || has(want, got));

export function scoreRegister(gold: GoldDocument, entry: Pick<RegisterEntry, "lines" | "uncovered">): RegisterScore {
  const score: RegisterScore = {
    file: gold.file,
    duties: gold.duties.length,
    found: [],
    pointed: [],
    missed: [],
    extra: { labelled: [], unlabelled: [] },
    mislabelled: [],
    who: { right: 0, of: 0, wrong: [] },
    deadline: { right: 0, of: 0, wrong: [] },
  };
  for (const duty of gold.duties) {
    const lines = entry.lines.filter((l) => has(l.quote, duty.says));
    if (!lines.length) {
      (entry.uncovered.some((u) => has(u.sentence, duty.says)) ? score.pointed : score.missed).push(duty.says);
      continue;
    }
    score.found.push(duty.says);
    if (lines.every((l) => l.kind === "permission")) score.mislabelled.push(duty.says);
    for (const field of ["who", "deadline"] as const) {
      const want = duty[field];
      if (want === undefined) continue;
      score[field].of += 1;
      const got = lines.map((l) => l[field] ?? null);
      if (got.some((g) => same(g, want))) score[field].right += 1;
      else score[field].wrong.push(`${duty.says}: got ${JSON.stringify(got[0])}, expected ${JSON.stringify(want)}`);
    }
  }
  for (const l of entry.lines) {
    if (gold.duties.some((d) => has(l.quote, d.says))) continue;
    score.extra[l.kind === "permission" ? "labelled" : "unlabelled"].push(l.requirement);
  }
  return score;
}
