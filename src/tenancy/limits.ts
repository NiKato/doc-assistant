/**
 * What an organisation may use, and has used. Every amount is taken in one statement before the work starts, so that
 * requests at the same moment can't go over a limit together.
 */
import { z } from "zod";
import type { Pricing } from "../config";
import type { Database, Tx } from "../db/database";
import { AppError } from "../errors";
import type { Embedder } from "../embeddings/embedder";
import type { StructuredLlm } from "../llm/structuredLlm";
import { estimateCostUsd } from "../observability/cost";
import { emptyUsage, type TokenUsage } from "../types";
import { type Actor, recordEvent } from "./securityLog";

const MEGABYTE = 1024 * 1024;
const MICRO = 1_000_000;

/** `per`: by month, or what is there now. `unit`: how many of the database's units one of the operator's is. */
export const LIMITS = {
  documents: { per: "now", unit: 1, env: "ORG_MAX_DOCUMENTS", standard: 1000, says: (n: number) => `${n} documents` },
  stored_bytes: { per: "now", unit: MEGABYTE, env: "ORG_MAX_STORAGE_MB", standard: 5000, says: (n: number) => `${n} MB of documents` },
  questions: { per: "month", unit: 1, env: "ORG_MAX_QUESTIONS_PER_MONTH", standard: 5000, says: (n: number) => `${n} questions a month` },
  extractions: { per: "month", unit: 1, env: "ORG_MAX_EXTRACTIONS_PER_MONTH", standard: 2000, says: (n: number) => `${n} files read a month` },
  spend_micro_usd: { per: "month", unit: MICRO, env: "ORG_MAX_SPEND_USD_PER_MONTH", standard: undefined, says: (n: number) => `$${n} of model use a month` },
} as const;
export type Limited = keyof typeof LIMITS;
export type Counted = "questions" | "extractions" | "spend_micro_usd";
export const LIMITED = Object.keys(LIMITS) as Limited[];

/** In the database's units. Undefined: no limit. */
export type Defaults = Partial<Record<Limited, number>>;

export function limitDefaults(env: NodeJS.ProcessEnv = process.env): Defaults {
  const out: Defaults = {};
  for (const what of LIMITED) {
    const { env: name, standard, unit } = LIMITS[what];
    const raw = env[name]?.trim();
    if (raw?.toLowerCase() === "none") continue;
    const n = z.coerce.number().nonnegative().max(1e9).safeParse(raw || standard);
    if (raw && !n.success) throw new AppError("CONFIG", `${name} must be a number, or none.`);
    if (n.success) out[what] = Math.round(n.data * unit);
  }
  return out;
}

const limitReached = (what: Limited, most: number) =>
  new AppError("LIMIT_REACHED", `Your organisation has reached its limit of ${LIMITS[what].says(most / LIMITS[what].unit)}. ${LIMITS[what].per === "month" ? "It starts again on the first of next month. " : ""}Whoever runs KatoDoc can raise it.`);

/** The limit of the organisation this transaction works for. Null: none. */
async function mostOf(tx: Tx, orgId: string, what: Limited, defaults: Defaults): Promise<number | null> {
  const [own] = await tx.query<{ most: string }>("SELECT most FROM katodoc.org_limits WHERE org_id = $1 AND what = $2", [orgId, what]);
  return own ? Number(own.most) : (defaults[what] ?? null);
}

const STORED = `SELECT count(*) AS documents, coalesce(sum(greatest(coalesce(v.bytes, 0), coalesce(d.incoming_bytes, 0))), 0) AS bytes
  FROM katodoc.documents d LEFT JOIN LATERAL (SELECT l.bytes FROM katodoc.document_versions l WHERE l.org_id = d.org_id AND l.document_id = d.id ORDER BY l.version DESC LIMIT 1) v ON true
  WHERE d.org_id = $1`;

/** Makes other uploads of this organisation wait until this transaction ends. Not FOR UPDATE: log entries would wait too. */
export const countAlone = (tx: Tx, orgId: string) => tx.query("SELECT 1 FROM katodoc.organizations WHERE id = $1 FOR NO KEY UPDATE", [orgId]);

export async function stored(tx: Tx, orgId: string): Promise<{ documents: number; bytes: number }> {
  const [now] = await tx.query<{ documents: string; bytes: string }>(STORED, [orgId]);
  return { documents: Number(now!.documents), bytes: Number(now!.bytes) };
}

/** Fails if a file that has just been entered is too much. One that makes nothing larger always fits. */
export async function assertFits(tx: Tx, orgId: string, before: { documents: number; bytes: number }, defaults: Defaults): Promise<void> {
  const now = await stored(tx, orgId);
  const [documents, bytes] = [await mostOf(tx, orgId, "documents", defaults), await mostOf(tx, orgId, "stored_bytes", defaults)];
  if (documents !== null && now.documents > documents && now.documents > before.documents) throw limitReached("documents", documents);
  if (bytes !== null && now.bytes > bytes && now.bytes > before.bytes) throw limitReached("stored_bytes", bytes);
}

export interface Reservation {
  /** What wasn't used after all. Goes back to the month it was taken from. */
  giveBack(amount: number): Promise<void>;
}
export interface Quota {
  /** All of `amount`, or an error with the code LIMIT_REACHED and nothing. */
  reserve(what: Counted, amount: number): Promise<Reservation>;
  /** Used already, whatever the limit says. */
  add(what: Counted, amount: number): Promise<void>;
}

const MONTH = "date_trunc('month', now() AT TIME ZONE 'UTC')::date";

export function orgQuota(db: Database, orgId: string, defaults: Defaults): Quota {
  const within = <T>(work: (tx: Tx) => Promise<T>) => db.withTenant({ orgId }, work);
  return {
    reserve: (what, amount) =>
      within(async (tx) => {
        const most = await mostOf(tx, orgId, what, defaults);
        const [taken] = await tx.query<{ month: string }>(
          `INSERT INTO katodoc.usage_counters AS u (org_id, what, month, used) SELECT $1, $2, ${MONTH}, $3::bigint WHERE $4::bigint IS NULL OR $3::bigint <= $4::bigint
           ON CONFLICT (org_id, what, month) DO UPDATE SET used = u.used + excluded.used WHERE $4::bigint IS NULL OR u.used + excluded.used <= $4::bigint
           RETURNING month::text`,
          [orgId, what, amount, most],
        );
        if (!taken) throw limitReached(what, most!);
        return {
          giveBack: async (n) => {
            if (n > 0) await within((later) => later.query("UPDATE katodoc.usage_counters SET used = greatest(0, used - $4::bigint) WHERE org_id = $1 AND what = $2 AND month = $3::date", [orgId, what, taken.month, n]));
          },
        };
      }),
    add: async (what, amount) => {
      if (amount > 0) {
        await within((tx) =>
          tx.query(`INSERT INTO katodoc.usage_counters AS u (org_id, what, month, used) VALUES ($1, $2, ${MONTH}, $3) ON CONFLICT (org_id, what, month) DO UPDATE SET used = u.used + excluded.used`, [orgId, what, amount]));
      }
    },
  };
}

const micro = (usd: number | null) => Math.ceil((usd ?? 0) * MICRO);
/** Fewer characters to a token than any language needs, so that the guess is never too low by much. */
const CHARS_PER_TOKEN = 2;

/**
 * Counts what a model costs for one organisation. Before each call the most it can cost is reserved, afterwards the
 * rest is given back. Without prices (a local model) there is nothing to count.
 */
export function countSpending(models: { llm: StructuredLlm; embedder: Embedder }, quota: Quota, pricing: Pricing | undefined, maxOutputTokens: number): { llm: StructuredLlm; embedder: Embedder } {
  if (!pricing) return models;
  const { llm, embedder } = models;
  const cost = (usage: TokenUsage) => micro(estimateCostUsd(usage, 0, pricing));
  return {
    llm: {
      ...llm,
      async generate(req) {
        const chars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0) + JSON.stringify(z.toJSONSchema(req.schema, { unrepresentable: "any" })).length;
        const input = Math.ceil(chars / CHARS_PER_TOKEN);
        // Read into the cache or not, whichever costs more.
        const most = Math.max(cost({ ...emptyUsage(), inputTokens: input }), cost({ ...emptyUsage(), cacheWriteTokens: input })) + cost({ ...emptyUsage(), outputTokens: maxOutputTokens });
        const held = await quota.reserve("spend_micro_usd", most);
        let spent = 0;
        try {
          const answer = await llm.generate(req);
          spent = cost(answer.usage);
          return answer;
        } catch (err) {
          // Cut off or refused: billed all the same.
          const usage = (err as { details?: { usage?: TokenUsage } }).details?.usage;
          if (usage) spent = cost(usage);
          throw err;
        } finally {
          await (spent > most ? quota.add("spend_micro_usd", spent - most) : held.giveBack(most - spent));
        }
      },
    },
    embedder: {
      ...embedder,
      async embed(texts, kind) {
        const result = await embedder.embed(texts, kind);
        await quota.add("spend_micro_usd", micro(estimateCostUsd(emptyUsage(), result.tokens, pricing)));
        return result;
      },
    },
  };
}

export interface Usage {
  what: Limited;
  /** In the operator's units: documents, MB, questions, files, dollars. */
  used: number;
  /** Null: no limit. */
  most: number | null;
  per: "now" | "month";
}

export async function usageOf(tx: Tx, orgId: string, defaults: Defaults): Promise<Usage[]> {
  const now = await stored(tx, orgId);
  const counters = await tx.query<{ what: Counted; used: string }>(`SELECT what, used FROM katodoc.usage_counters WHERE org_id = $1 AND month = ${MONTH}`, [orgId]);
  const used = (what: Limited) => (what === "documents" ? now.documents : what === "stored_bytes" ? now.bytes : Number(counters.find((c) => c.what === what)?.used ?? 0));
  const out: Usage[] = [];
  for (const what of LIMITED) {
    const { unit, per } = LIMITS[what];
    const most = await mostOf(tx, orgId, what, defaults);
    out.push({ what, used: Math.round((used(what) / unit) * 100) / 100, most: most === null ? null : most / unit, per });
  }
  return out;
}

/** For the operator. `most` in the units of the settings; undefined: as the server is set again. */
export const setLimit = (db: Database, orgId: string, what: Limited, most: number | undefined, actor: Actor): Promise<void> =>
  db.withTenant({ orgId }, async (tx) => {
    if (most === undefined) await tx.query("DELETE FROM katodoc.org_limits WHERE org_id = $1 AND what = $2", [orgId, what]);
    else await tx.query("INSERT INTO katodoc.org_limits (org_id, what, most) VALUES ($1, $2, $3) ON CONFLICT (org_id, what) DO UPDATE SET most = excluded.most", [orgId, what, Math.round(most * LIMITS[what].unit)]);
    await recordEvent(tx, orgId, { actor, action: "organization.set_limit", resource: { type: "limit", id: `${what}=${most ?? "default"}` } });
  });
