/**
 * Takes secrets and, if asked for, personal data out of a text before it is indexed or shown to a model. What was
 * there is replaced by a note, so quotes are checked against the text with the note in it. The original file stays.
 *
 * It finds things by their form and misses others: a password in a sentence, a key of a service not listed here, names,
 * addresses, dates of birth, anything in a picture. Never tell anybody that a document is free of personal data.
 */
import type { NormalizedDocument } from "../types";

export interface RedactOptions {
  secrets: boolean;
  personal: boolean;
}
/** What was taken out, never the text itself. */
export interface Redacted {
  kind: string;
  count: number;
}

interface Pattern {
  kind: string;
  re: RegExp;
  /** The form alone isn't enough. */
  really?: (match: string) => boolean;
  /** Keep this much of what was matched. */
  keep?: (match: string) => string;
}

// Every repetition has an upper limit or a start that can't repeat, so that no document can make these slow.
const B64 = "[A-Za-z0-9+/=]";
const KEY_END = "-----END (?:[A-Z]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----";
const SECRETS: Pattern[] = [
  // Whole, or without its end. An end alone, for a key that runs over two pages: withoutKeyEnds().
  { kind: "private key", re: new RegExp(`-----BEGIN (?:[A-Z]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----(?:(?:(?!-----BEGIN )[\\s\\S]){0,8000}?${KEY_END}|(?:\\s{1,4}${B64}{20,200}){0,200})`, "g") },
  { kind: "access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "access key", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255}|glpat-[A-Za-z0-9_-]{20,255}|npm_[A-Za-z0-9]{36})(?![A-Za-z0-9])/g },
  { kind: "access key", re: /\bxox[abeoprs]-[A-Za-z0-9-]{10,255}/g },
  { kind: "access key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,255}/g },
  { kind: "access key", re: /\bsk-[A-Za-z0-9_-]{20,255}/g, really: (m) => /\d/.test(m) && /[A-Z]/.test(m) },
  { kind: "access key", re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g },
  { kind: "access key", re: /\bkatodoc_[A-Za-z0-9_-]{20,255}/g },
  { kind: "access token", re: /\beyJ[A-Za-z0-9_-]{10,2000}\.eyJ[A-Za-z0-9_-]{10,4000}\.[A-Za-z0-9_-]{10,2000}/g },
  // https://user:password@host
  { kind: "password", re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{1,100}:[^\s/@]{1,200}@/gi, keep: (m) => m.slice(0, m.indexOf(":", m.indexOf("://") + 3) + 1), really: (m) => !/[<{$]/.test(m) },
  // "API key: 9fJ2kQ…": only what looks random, so that rules about passwords stay as they are.
  {
    kind: "password or key",
    re: /\b(?:api[ _-]?key|access[ _-]?key|secret(?:[ _-]?key)?|client[ _-]?secret|token|password|passwd|pwd)["']?\s{0,3}[:=]\s{0,3}["']?[^\s"'<>]{12,200}/gi,
    keep: (m) => /^[^:=]*[:=]\s*["']?/.exec(m)![0],
    really: (m) => { const v = m.replace(/^[^:=]*[:=]\s*["']?/, ""); return /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v) && !v.startsWith("["); },
  },
];

const PERSONAL: Pattern[] = [
  { kind: "email address", re: /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,5}/gu },
  { kind: "bank account", re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g, really: isIban },
  { kind: "payment card", re: /(?<![\d.,-])[2-6](?:[ -]?\d){12,18}(?![\d-]|[.,]\d)/g, really: isCard },
  { kind: "phone number", re: /(?<![\d+])\+\d{1,3}(?:[ ()./-]{0,2}\d){6,13}(?!\d)/g },
  { kind: "phone number", re: /(?<![\p{L}\d.,/-]|\d )\(?(?:0[1-9]\d{0,3}|00[1-9]\d{0,2})\)?[ /-]\d(?:[ -]?\d){4,9}(?![ .,-]?\d)/gu },
];

/** Remainder of the number in which letters count as 10 to 35 (ISO 13616). */
function isIban(text: string): boolean {
  const s = text.replaceAll(" ", "");
  if (s.length < 15 || s.length > 34) return false;
  let rest = 0;
  for (const c of s.slice(4) + s.slice(0, 4)) rest = Number(`${rest}${parseInt(c, 36)}`) % 97;
  return rest === 1;
}

/** The check digit every payment card has (Luhn). */
function isCard(text: string): boolean {
  const digits = text.replace(/\D/g, "");
  const sum = [...digits].reverse().reduce((s, c, i) => {
    const n = Number(c) * (i % 2 ? 2 : 1);
    return s + (n > 9 ? n - 9 : n);
  }, 0);
  return sum % 10 === 0 && /[1-9]/.test(digits);
}

/** Lines of a key in front of its end, whose beginning is somewhere else. Walks back from each end, so its time can't grow. */
function withoutKeyEnds(text: string, found: () => void): string {
  let [out, done] = ["", 0];
  for (const m of text.matchAll(new RegExp(KEY_END, "g"))) {
    const floor = Math.max(done, m.index - 8000);
    let from = m.index;
    // Only the last line of a key is short.
    for (let shortest = 1; ; shortest = 20) {
      let end = from;
      while (end > floor && /\s/.test(text[end - 1]!)) end -= 1;
      let start = end;
      while (start > floor && /[A-Za-z0-9+/=]/.test(text[start - 1]!)) start -= 1;
      if (end - start < shortest || (start > floor && !/\s/.test(text[start - 1]!))) break;
      from = start;
    }
    out += `${text.slice(done, from)}[private key removed]`;
    done = m.index + m[0].length;
    found();
  }
  return out + text.slice(done);
}

export function redactText(text: string, opts: RedactOptions): { text: string; redacted: Redacted[] } {
  const counts = new Map<string, number>();
  const count = (kind: string) => void counts.set(kind, (counts.get(kind) ?? 0) + 1);
  let out = text;
  for (const { kind, re, really, keep } of [...(opts.secrets ? SECRETS : []), ...(opts.personal ? PERSONAL : [])]) {
    out = out.replace(re, (match) => {
      if (really && !really(match)) return match;
      count(kind);
      const end = match.endsWith("@") ? "@" : "";
      return `${keep?.(match) ?? ""}[${kind} removed]${end}`;
    });
  }
  if (opts.secrets) out = withoutKeyEnds(out, () => count("private key"));
  return { text: out, redacted: listed(counts) };
}

export function redactDocument(doc: NormalizedDocument, opts: RedactOptions): { doc: NormalizedDocument; redacted: Redacted[] } {
  const counts = new Map<string, number>();
  const clean = (text: string) => {
    const r = redactText(text, opts);
    for (const { kind, count } of r.redacted) counts.set(kind, (counts.get(kind) ?? 0) + count);
    return r.text;
  };
  const sections = doc.sections.map((s) => ({ ...s, heading: s.heading === null ? null : clean(s.heading), text: clean(s.text) }));
  return { doc: { ...doc, title: clean(doc.title), sections }, redacted: listed(counts) };
}

const listed = (counts: Map<string, number>): Redacted[] => [...counts].map(([kind, count]) => ({ kind, count }));
