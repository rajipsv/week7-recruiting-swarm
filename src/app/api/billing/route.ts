import { fail, ok, withErrors } from "@/lib/api";
import { getRecruiterId } from "@/lib/auth";
import { billingMode, isRazorpayConfigured } from "@/lib/env";
import type { BillingSummaryDto } from "@/lib/plans";
import { prisma } from "@/lib/prisma";
import { getUsage } from "@/lib/quota";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withErrors(async () => {
  const ownerId = await getRecruiterId();
  if (!ownerId) return fail("UNAUTHORIZED", "Unauthorized");

  const [{ sub, tokensUsed }, payments] = await Promise.all([
    getUsage(ownerId),
    prisma.payment.findMany({
      where: { ownerId },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { id: true, amountPaise: true, currency: true, status: true, createdAt: true },
    }),
  ]);

  const dto: BillingSummaryDto = {
    tier: sub.tier,
    status: sub.status,
    planName: sub.planName,
    pricePaise: sub.pricePaise,
    currency: "INR",
    tokensUsed,
    tokenQuota: sub.tokenQuota,
    periodStart: sub.periodStart.toISOString(),
    periodEnd: sub.periodEnd.toISOString(),
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    razorpayConfigured: isRazorpayConfigured(),
    billingMode: billingMode(),
    payments: payments.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })),
  };
  return ok(dto);
});
