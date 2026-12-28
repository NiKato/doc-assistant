/**
 * How often something may be tried, per person and per address. Kept in memory: there is one server process, and a
 * restart forgetting the counts gives an attacker nothing worth having.
 */
import { isIPv6 } from "node:net";
import { HttpError } from "../http";

const MINUTE = 60_000;
export const LIMITS = {
  /** Anything that checks a password, code or token, from one address. An office shares one. */
  address: { max: 60, ms: 15 * MINUTE },
  /** Wrong passwords for one account, from anywhere. */
  account: { max: 10, ms: 15 * MINUTE },
  /** Wrong passwords and codes by somebody already signed in. */
  person: { max: 10, ms: 15 * MINUTE },
  resetMail: { max: 3, ms: 60 * MINUTE },
  /** Invites one organisation can send. */
  invites: { max: 50, ms: 24 * 60 * MINUTE },
  /** Each reads and encrypts everything there is. */
  exports: { max: 5, ms: 24 * 60 * MINUTE },
  /** Requests of any kind. Far above what a person does, or a program that waits for its answers. */
  requests: { max: 600, ms: MINUTE },
  organizationRequests: { max: 3000, ms: MINUTE },
} as const;

export class Attempts {
  private readonly counts = new Map<string, { n: number; until: number }>();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 50_000,
  ) {}

  /** Counts first and checks after, so that many at the same moment don't all get through. */
  take(kind: keyof typeof LIMITS, who: string): { forgive(): void } {
    const [key, now, { max, ms }] = [`${kind} ${who}`, this.now(), LIMITS[kind]];
    let entry = this.counts.get(key);
    if (!entry || entry.until <= now) {
      this.makeRoom(now);
      this.counts.set(key, (entry = { n: 0, until: now + ms }));
    }
    if (entry.n >= max) {
      const seconds = Math.ceil((entry.until - now) / 1000);
      const [code, what] = kind === "requests" ? ["TOO_MANY_REQUESTS", `Too many requests: at most ${max} a minute for one person or access key.`]
        : kind === "organizationRequests" ? ["TOO_MANY_REQUESTS", `Too many requests: at most ${max} a minute for one organisation.`]
        : ["TOO_MANY_ATTEMPTS", "Too many attempts."];
      throw new HttpError(429, code!, `${what} Try again in ${seconds < 60 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`}.`, { "retry-after": String(seconds) });
    }
    entry.n++;
    const taken = entry;
    // It was right, so it wasn't guessing.
    return { forgive: () => void (taken.n > 0 && taken.n--) };
  }

  private makeRoom(now: number) {
    if (this.counts.size < this.maxKeys) return;
    for (const [key, e] of this.counts) if (e.until <= now) this.counts.delete(key);
    // Still full: the oldest go. Map keeps the order they came in.
    for (const key of this.counts.keys()) {
      if (this.counts.size < this.maxKeys) break;
      this.counts.delete(key);
    }
  }
}

/** One household or server has a whole /64 of IPv6 addresses to try from, so those count as one. */
export function addressKey(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const [head = "", tail] = ip.toLowerCase().split("%")[0]!.split("::");
  const groups = head.split(":").filter(Boolean);
  if (tail !== undefined) while (groups.length < 8 - tail.split(":").filter(Boolean).length) groups.push("0");
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
