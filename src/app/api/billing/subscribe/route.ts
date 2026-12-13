import { createHash } from "node:crypto";
import { fail, ok, withErrors } from "@/lib/api";
import { getRecruiterId } from "@/lib/auth";
import { billingMode, isFixtureMode } from "@/lib/env";
import { logError, logEvent } from "@/lib/log";
import { PRO_ORDER_DAYS, type SubscribeResponseDto } from "@/lib/plans";
import { prisma } from "@/lib/prisma";
import { describeRazorpayError, FIXTURE_KEY_ID, getRazorpay } from "@/lib/razorpay";
import { ORDER_PURPOSE_PRO_DAYS } from "@/lib/razorpay-events";
import { getPlan, getSubscription } from "@/lib/subscription";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SCOPE = "billing-subscribe";

const shortHash = (s: string, n: number) => createHash("sha256").update(s).digest("hex").slice(0, n);

/** Records the pending checkout. Tier stays FREE: only the webhook grants PRO. */
async function saveCreated(ownerId: string, razorpaySubscriptionId: string) {
  const data = { tier: "FREE" as const, status: "CREATED" as const, razorpaySubscriptionId, cancelAtPeriodEnd: false };
  await prisma.subscription.upsert({ where: { ownerId }, create: { ownerId, ...data }, update: data });
}

/**
 * Order mode: one Razorpay Order buys PRO_ORDER_DAYS of Pro. Allowed while already Pro (the webhook extends
 * from the current end). The Subscription row is not touched here; the `order.paid` webhook grants Pro.
 */
async function createOrder(ownerId: string, razorpay: ReturnType<typeof getRazorpay>) {
  const { pricePaise: amountPaise } = await getPlan("PRO");

  if (!razorpay) {
    // Deterministic per owner and amount so fixture runs and tests are stable.
    const orderId = `order_fixture_${shortHash(`${ownerId}|${amountPaise}`, 14)}`;
    logEvent(SCOPE, "order_created_fixture", { ownerId, orderId, amountPaise });
    return ok<SubscribeResponseDto>({ mode: "order", orderId, amountPaise, currency: "INR", keyId: FIXTURE_KEY_ID });
  }

  // receipt ≤ 40 chars: "pro_" (4) + 12 hex + "_" + 13-digit ms timestamp = 30.
  const receipt = `pro_${shortHash(ownerId, 12)}_${Date.now()}`;
  let orderId: string;
  try {
    const created = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt,
      notes: { ownerId, purpose: ORDER_PURPOSE_PRO_DAYS, days: String(PRO_ORDER_DAYS) },
    });
    orderId = created.id;
  } catch (err) {
    const d = describeRazorpayError(err);
    logError(SCOPE, "razorpay_order_failed", new Error(d.description), { ownerId, statusCode: d.statusCode });
    return fail("INTERNAL", "Could not start checkout with Razorpay. Try again.", { status: 502 });
  }

  logEvent(SCOPE, "order_created", { ownerId, orderId, amountPaise });
  return ok<SubscribeResponseDto>({
    mode: "order",
    orderId,
    amountPaise,
    currency: "INR",
    keyId: (process.env.RAZORPAY_KEY_ID ?? "").trim(),
  });
}

export const POST = withErrors(async () => {
  const ownerId = await getRecruiterId();
  if (!ownerId) return fail("UNAUTHORIZED", "Unauthorized");

  if (billingMode() === "order") {
    const razorpay = getRazorpay();
    if (!razorpay && !isFixtureMode()) return fail("NOT_CONFIGURED", "Payments are not set up yet.");
    return createOrder(ownerId, razorpay);
  }

  const sub = await getSubscription(ownerId);
  if (sub.tier === "PRO") return fail("CONFLICT", "You are already on the Pro plan.");

  const razorpay = getRazorpay();
  if (!razorpay && !isFixtureMode()) return fail("NOT_CONFIGURED", "Payments are not set up yet.");

  // A checkout that was opened but not completed can be reused instead of creating another subscription.
  if (sub.status === "CREATED" && sub.razorpaySubscriptionId) {
    const keyId = razorpay ? (process.env.RAZORPAY_KEY_ID ?? "").trim() : FIXTURE_KEY_ID;
    logEvent(SCOPE, "reused", { ownerId, subscriptionId: sub.razorpaySubscriptionId });
    return ok<SubscribeResponseDto>({ mode: "subscription", subscriptionId: sub.razorpaySubscriptionId, keyId });
  }

  if (!razorpay) {
    const id = `sub_fixture_${shortHash(ownerId, 14)}`;
    await saveCreated(ownerId, id);
    logEvent(SCOPE, "created_fixture", { ownerId, subscriptionId: id });
    return ok<SubscribeResponseDto>({ mode: "subscription", subscriptionId: id, keyId: FIXTURE_KEY_ID });
  }

  let subscriptionId: string;
  try {
    const created = await razorpay.subscriptions.create({
      plan_id: (process.env.RAZORPAY_PRO_PLAN_ID ?? "").trim(),
      total_count: 12,
      customer_notify: 1,
      notes: { ownerId },
    });
    subscriptionId = created.id;
  } catch (err) {
    const d = describeRazorpayError(err);
    logError(SCOPE, "razorpay_failed", new Error(d.description), { ownerId, statusCode: d.statusCode });
    return fail("INTERNAL", "Could not start checkout with Razorpay. Try again.", { status: 502 });
  }

  await saveCreated(ownerId, subscriptionId);
  logEvent(SCOPE, "created", { ownerId, subscriptionId });
  return ok<SubscribeResponseDto>({
    mode: "subscription",
    subscriptionId,
    keyId: (process.env.RAZORPAY_KEY_ID ?? "").trim(),
  });
});
