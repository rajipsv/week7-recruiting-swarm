import type { PlanTier, SubscriptionStatus } from "@prisma/client";
import { PLAN_DEFAULTS, type PlanDefinition, type Tier } from "@/lib/plans";
import { prisma } from "@/lib/prisma";
import { PRO_STATUSES } from "@/lib/razorpay-events";

/** The subscription as the rest of the app sees it: effective tier, its plan, and the current usage period. */
export type EffectiveSubscription = {
  ownerId: string;
  tier: Tier;
  status: SubscriptionStatus;
  planName: string;
  pricePaise: number;
  tokenQuota: number;
  periodStart: Date;
  periodEnd: Date;
  cancelAtPeriodEnd: boolean;
  razorpaySubscriptionId: string | null;
};


/** UTC calendar month containing `now`: [first day 00:00Z, first day of next month 00:00Z). */
export function calendarMonth(now: Date): { start: Date; end: Date } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  return { start: new Date(Date.UTC(y, m, 1)), end: new Date(Date.UTC(y, m + 1, 1)) };
}

/**
 * PRO only when the row says PRO, the status still grants it, and the paid period has not ended
 * (`currentPeriodEnd` unset, or later than `now`). Order-mode Pro expires with no webhook, and a late
 * subscription renewal webhook also falls back to FREE until it arrives. Everything else (incl. no row) is FREE.
 */
export function effectiveTier(
  sub: { tier: PlanTier; status: SubscriptionStatus; currentPeriodEnd?: Date | null } | null,
  now: Date = new Date(),
): Tier {
  if (!sub) return "FREE";
  if (sub.tier !== "PRO" || !PRO_STATUSES.has(sub.status)) return "FREE";
  if (sub.currentPeriodEnd && sub.currentPeriodEnd.getTime() <= now.getTime()) return "FREE";
  return "PRO";
}

/** The Plan row for `tier`, falling back to PLAN_DEFAULTS when the table has no row yet. */
export async function getPlan(tier: Tier): Promise<PlanDefinition & { razorpayPlanId: string | null }> {
  const row = await prisma.plan.findUnique({ where: { tier } });
  const d = PLAN_DEFAULTS[tier];
  if (!row) return { ...d, razorpayPlanId: null };
  return {
    tier,
    name: row.name,
    pricePaise: row.pricePaise,
    currency: "INR",
    monthlyTokenQuota: row.monthlyTokenQuota,
    razorpayPlanId: row.razorpayPlanId,
  };
}

/**
 * Usage period for an owner. PRO with a stored Razorpay period that contains `now` uses it; everything else
 * (FREE, missing dates, or a stale period whose renewal webhook has not arrived yet) uses the UTC calendar month.
 */
function periodFor(
  tier: Tier,
  row: { currentPeriodStart: Date | null; currentPeriodEnd: Date | null } | null,
  now: Date,
): { start: Date; end: Date } {
  const start = row?.currentPeriodStart;
  const end = row?.currentPeriodEnd;
  if (tier === "PRO" && start && end && start.getTime() <= now.getTime() && now.getTime() < end.getTime()) {
    return { start, end };
  }
  return calendarMonth(now);
}

/** Never throws for a missing Subscription row: that is treated as FREE / ACTIVE (nothing is inserted). */
export async function getSubscription(ownerId: string, now = new Date()): Promise<EffectiveSubscription> {
  const row = await prisma.subscription.findUnique({ where: { ownerId } });
  const tier = effectiveTier(row, now);
  const plan = await getPlan(tier);
  const period = periodFor(tier, row, now);
  return {
    ownerId,
    tier,
    status: row?.status ?? "ACTIVE",
    planName: plan.name,
    pricePaise: plan.pricePaise,
    tokenQuota: plan.monthlyTokenQuota,
    periodStart: period.start,
    periodEnd: period.end,
    cancelAtPeriodEnd: row?.cancelAtPeriodEnd ?? false,
    razorpaySubscriptionId: row?.razorpaySubscriptionId ?? null,
  };
}
