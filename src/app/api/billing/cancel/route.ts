import { fail, ok, withErrors } from "@/lib/api";
import { getRecruiterId } from "@/lib/auth";
import { billingMode, isFixtureMode } from "@/lib/env";
import { logError, logEvent } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { describeRazorpayError, getRazorpay } from "@/lib/razorpay";
import { getSubscription } from "@/lib/subscription";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SCOPE = "billing-cancel";

/** Cancels at the end of the current cycle. Pro stays until then; the `subscription.cancelled` webhook downgrades. */
export const POST = withErrors(async () => {
  const ownerId = await getRecruiterId();
  if (!ownerId) return fail("UNAUTHORIZED", "Unauthorized");

  // Order mode sells fixed blocks of days with no renewal, so there is nothing to stop.
  if (billingMode() === "order") return fail("CONFLICT", "Nothing to cancel: Pro ends on its own.");

  const sub = await getSubscription(ownerId);
  if (sub.tier !== "PRO" || !sub.razorpaySubscriptionId) {
    return fail("CONFLICT", "There is no active Pro subscription to cancel.");
  }
  if (sub.cancelAtPeriodEnd) return ok({ cancelAtPeriodEnd: true, periodEnd: sub.periodEnd.toISOString() });

  const razorpay = getRazorpay();
  if (!razorpay && !isFixtureMode()) return fail("NOT_CONFIGURED", "Payments are not set up yet.");

  if (razorpay) {
    try {
      await razorpay.subscriptions.cancel(sub.razorpaySubscriptionId, true);
    } catch (err) {
      const d = describeRazorpayError(err);
      logError(SCOPE, "razorpay_failed", new Error(d.description), {
        ownerId,
        subscriptionId: sub.razorpaySubscriptionId,
        statusCode: d.statusCode,
      });
      return fail("INTERNAL", "Could not cancel with Razorpay. Try again.", { status: 502 });
    }
  }

  await prisma.subscription.update({ where: { ownerId }, data: { cancelAtPeriodEnd: true } });
  logEvent(SCOPE, razorpay ? "cancelled_at_period_end" : "cancelled_fixture", {
    ownerId,
    subscriptionId: sub.razorpaySubscriptionId,
  });
  return ok({ cancelAtPeriodEnd: true, periodEnd: sub.periodEnd.toISOString() });
});
