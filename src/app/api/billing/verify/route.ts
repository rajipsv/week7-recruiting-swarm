import { z } from "zod";
import { fail, ok, withErrors } from "@/lib/api";
import { getRecruiterId } from "@/lib/auth";
import { isFixtureMode, isRazorpayConfigured } from "@/lib/env";
import { logEvent } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { FIXTURE_KEY_SECRET, verifyCheckoutSignature, verifyOrderSignature } from "@/lib/razorpay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SCOPE = "billing-verify";

const id = z.string().min(1).max(100);
const signature = z.string().min(1).max(200);

const SubscriptionShape = z.object({
  razorpay_payment_id: id,
  razorpay_subscription_id: id,
  razorpay_signature: signature,
});
const OrderShape = z.object({
  razorpay_payment_id: id,
  razorpay_order_id: id,
  razorpay_signature: signature,
});

/**
 * Confirms the checkout handler's signature, for either a subscription or a one-time order checkout.
 * Does NOT change the tier: the webhook is the source of truth.
 * Fixture mode signs with RAZORPAY_KEY_SECRET if set, else FIXTURE_KEY_SECRET.
 */
export const POST = withErrors(async (req: Request) => {
  const ownerId = await getRecruiterId();
  if (!ownerId) return fail("UNAUTHORIZED", "Unauthorized");

  const fixture = !isRazorpayConfigured() && isFixtureMode();
  if (!isRazorpayConfigured() && !fixture) return fail("NOT_CONFIGURED", "Payments are not set up yet.");

  const json: unknown = await req.json().catch(() => null);
  const keySecret = (process.env.RAZORPAY_KEY_SECRET ?? "").trim() || (fixture ? FIXTURE_KEY_SECRET : "");

  const order = OrderShape.safeParse(json);
  if (order.success) {
    const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } = order.data;
    if (!verifyOrderSignature({ orderId, paymentId, signature: sig }, keySecret)) {
      logEvent(SCOPE, "invalid_signature", { ownerId, orderId });
      return fail("INVALID_SIGNATURE", "Payment signature could not be verified.");
    }
    logEvent(SCOPE, "verified_order", { ownerId, orderId, paymentId });
    return ok({ verified: true as const });
  }

  const body = SubscriptionShape.safeParse(json);
  if (!body.success) return fail("VALIDATION_FAILED", "Invalid payment confirmation", { details: body.error.issues });
  const { razorpay_payment_id: paymentId, razorpay_subscription_id: subscriptionId, razorpay_signature: sig } =
    body.data;

  if (!verifyCheckoutSignature({ paymentId, subscriptionId, signature: sig }, keySecret)) {
    logEvent(SCOPE, "invalid_signature", { ownerId, subscriptionId });
    return fail("INVALID_SIGNATURE", "Payment signature could not be verified.");
  }

  const row = await prisma.subscription.findUnique({ where: { ownerId }, select: { razorpaySubscriptionId: true } });
  if (row?.razorpaySubscriptionId !== subscriptionId) {
    logEvent(SCOPE, "subscription_mismatch", { ownerId, subscriptionId });
    return fail("NOT_FOUND", "Subscription not found");
  }

  logEvent(SCOPE, "verified", { ownerId, subscriptionId, paymentId });
  return ok({ verified: true as const });
});
