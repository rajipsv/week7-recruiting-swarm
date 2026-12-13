/**
 * Billing constants and DTOs shared by server and client (no Prisma or Next imports here).
 * All money is integer paise. Never use floats for money; format only at the edge with formatPaise().
 */

export type Tier = "FREE" | "PRO";

export type PlanDefinition = {
  tier: Tier;
  name: string;
  pricePaise: number;
  currency: "INR";
  monthlyTokenQuota: number;
};

/** Source of truth for the seed and for fallbacks when the Plan table has no row yet. */
export const PLAN_DEFAULTS: Record<Tier, PlanDefinition> = {
  FREE: { tier: "FREE", name: "Free", pricePaise: 0, currency: "INR", monthlyTokenQuota: 200_000 },
  PRO: { tier: "PRO", name: "Pro", pricePaise: 99_900, currency: "INR", monthlyTokenQuota: 5_000_000 },
};

/** Pre-flight estimate of Claude tokens for one resume (parse + outreach draft). Used before work starts. */
export const TOKENS_PER_RESUME_ESTIMATE = 12_000;
/** Tokens recorded per Claude operation when FIXTURE_MODE=1 (no real call), so quotas are testable offline. */
export const FIXTURE_TOKENS = { parse: 9_000, draft: 3_000 } as const;

/** Usage at or above this fraction of the quota shows a warning in the UI. */
export const USAGE_WARN_FRACTION = 0.8;

/** Formats integer paise as rupees, e.g. 99900 -> "₹999", 99950 -> "₹999.50". */
export function formatPaise(paise: number, currency: "INR" = "INR"): string {
  if (!Number.isInteger(paise)) throw new Error(`Amount must be integer paise, got ${paise}`);
  const rupees = Math.trunc(paise / 100);
  const rest = Math.abs(paise % 100);
  const whole = new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: 0 }).format(rupees);
  return rest === 0 ? whole : `${whole}.${String(rest).padStart(2, "0")}`;
}

/** GET /api/billing response body (inside the usual { success, data } envelope). */
export type BillingSummaryDto = {
  tier: Tier;
  status: string; // SubscriptionStatus
  planName: string;
  pricePaise: number;
  currency: "INR";
  tokensUsed: number;
  tokenQuota: number;
  periodStart: string; // ISO
  periodEnd: string; // ISO, when usage resets
  cancelAtPeriodEnd: boolean;
  razorpayConfigured: boolean; // false -> hide/disable Upgrade with an explanation
  payments: { id: string; amountPaise: number; currency: string; status: string; createdAt: string }[];
};

/** POST /api/billing/subscribe response body. */
export type SubscribeResponseDto = {
  subscriptionId: string;
  keyId: string; // public Razorpay key id for checkout.js
};

/** `details` of a 402 QUOTA_EXCEEDED error. */
export type QuotaExceededDetails = {
  tier: Tier;
  tokensUsed: number;
  tokenQuota: number;
  requested: number;
  resetsAt: string; // ISO
};
