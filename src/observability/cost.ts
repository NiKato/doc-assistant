import type { Pricing } from "../config";
import type { TokenUsage } from "../types";

/** Estimated USD cost, or null when pricing isn't configured. Estimates, not invoices. */
export function estimateCostUsd(usage: TokenUsage, embeddingTokens: number, pricing: Pricing | undefined): number | null {
  if (!pricing) return null;
  const perTok = (perMTok: number | undefined) => (perMTok ?? 0) / 1_000_000;
  const cost =
    usage.inputTokens * perTok(pricing.inputPerMTok) +
    usage.outputTokens * perTok(pricing.outputPerMTok) +
    usage.cacheReadTokens * perTok(pricing.cacheReadPerMTok ?? pricing.inputPerMTok) +
    usage.cacheWriteTokens * perTok(pricing.cacheWritePerMTok ?? pricing.inputPerMTok) +
    embeddingTokens * perTok(pricing.embeddingPerMTok);
  return Math.round(cost * 1e6) / 1e6;
}
