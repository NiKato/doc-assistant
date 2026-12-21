/**
 * Who and by when, read from a quote by its wording. Used where the model left them out: it often returns
 * null for a deadline that is plainly in the quote. Both return the quote's own words, or null.
 * English only. A sentence that names nobody ("Receipts must be submitted…") gives null, not a guess.
 */
const COUNT = "(?:\\d[\\d,.]*|an?|one|two|three|four|five|six|seven|eight|nine|ten|fourteen|fifteen|thirty|sixty|ninety)";
const UNIT = "(?:(?:working|business|calendar|consecutive) )?(?:minutes?|hours?|days?|weeks?|months?|years?)";
const MONTH = "(?:January|February|March|April|May|June|July|August|September|October|November|December)";
const DEADLINES = [
  `within (?:the (?:first|next) )?${COUNT} ${UNIT}`,
  `(?:at least|no later than|not later than|at the latest) ${COUNT} ${UNIT} (?:in advance|before(?: [\\w'’-]+){1,3}|after(?: [\\w'’-]+){1,3})`,
  `(?:by|before|no later than|not later than) (?:the end of (?:the |each |every )?[\\w'’-]+|${MONTH} \\d{1,2}|\\d{1,2} ${MONTH})(?:,? \\d{4})?`,
  `${COUNT} ${UNIT} (?:from|after|before)(?: [\\w'’-]+){1,2}`,
  "(?:on|by the end of) the same (?:working |business )?day",
].map((p) => new RegExp(`\\b${p}\\b`, "i"));

export function deadlineIn(quote: string): string | null {
  const hits = DEADLINES.map((re) => re.exec(quote)).filter((m) => m !== null);
  // The first one stated belongs to the duty; later ones are usually what happens when it is missed.
  return hits.sort((a, b) => a.index - b.index || b[0].length - a[0].length)[0]?.[0] ?? null;
}

const PEOPLE =
  "(?:employees?|staff|everyone|everybody|managers?|supervisors?|workers?|contractors?|freelancers?|interns?|trainees?|apprentices?|vendors?|suppliers?|visitors?|guests?|customers?|clients?|users?|members?|parents?|drivers?|travellers?|travelers?|directors?|officers?|administrators?|admins?|owners?|teams?|departments?|recruits?|hires|joiners|leavers|parties|party)";
const WORD = "[\\p{L}\\p{N}'’-]+";
/** People at the start of the sentence, as its subject: "New vendors must…", "Birth and adoptive parents receive…". */
const SUBJECT = new RegExp(`^(?:${WORD} ){0,3}?${PEOPLE}(?:(?:, | and | or |, and )(?:${WORD} ){0,2}?${PEOPLE})*(?= )`, "iu");
/** A people word that only describes a thing: "Employee records must…", "Customer data must…". */
const VERB = /^ (?:who|that|with|on|in|of|must|shall|should|may|can|cannot|will|need|needs|have|has|are|is|do|does|receives?|assigns?|reports?|agrees?|[a-z]+s?\b(?= (?:the|a|an|all|any|every|their|your|its|to)\b))/i;

export function whoAtStart(quote: string): string | null {
  const m = SUBJECT.exec(quote.trim());
  if (!m || !VERB.test(quote.trim().slice(m[0].length))) return null;
  // A verb or preposition inside means the people are not the subject: "Ask your manager to…", "Requests to managers…".
  return /\b(?:to|from|by|for|with|of|the|must|should|ask|tell|contact|if|when|as|only)\b/i.test(m[0].replace(/^the /i, "")) ? null : m[0];
}
