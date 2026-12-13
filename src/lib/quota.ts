import type { QuotaExceededDetails } from "@/lib/plans";
import { prisma } from "@/lib/prisma";
import { getSubscription, type EffectiveSubscription } from "@/lib/subscription";

/** failureReason written on an application stopped by the quota. The UI matches on this text. */
export const QUOTA_FAILURE_REASON = "Monthly token limit reached";

export class QuotaExceededError extends Error {
  readonly details: QuotaExceededDetails;
  constructor(details: QuotaExceededDetails) {
    super(QUOTA_FAILURE_REASON);
    this.name = "QuotaExceededError";
    this.details = details;
  }
}

/** Effective subscription plus tokens used in its current period (0 when no UsagePeriod row exists yet). */
export async function getUsage(ownerId: string, now = new Date()): Promise<{ sub: EffectiveSubscription; tokensUsed: number }> {
  const sub = await getSubscription(ownerId, now);
  const row = await prisma.usagePeriod.findUnique({
    where: { ownerId_periodStart: { ownerId, periodStart: sub.periodStart } },
  });
  return { sub, tokensUsed: row?.tokensUsed ?? 0 };
}

/** Throws QuotaExceededError when tokensUsed + requestedTokens > tokenQuota. */
export async function assertQuota(ownerId: string, requestedTokens: number, now = new Date()): Promise<void> {
  const { sub, tokensUsed } = await getUsage(ownerId, now);
  if (tokensUsed + requestedTokens > sub.tokenQuota) {
    throw new QuotaExceededError({
      tier: sub.tier,
      tokensUsed,
      tokenQuota: sub.tokenQuota,
      requested: requestedTokens,
      resetsAt: sub.periodEnd.toISOString(),
    });
  }
}
