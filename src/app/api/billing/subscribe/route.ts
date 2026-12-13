import { createHash } from "node:crypto";
import { fail, ok, withErrors } from "@/lib/api";
import { getRecruiterId } from "@/lib/auth";
import { isFixtureMode } from "@/lib/env";
import { logError, logEvent } from "@/lib/log";
import type { SubscribeResponseDto } from "@/lib/plans";
import { prisma } from "@/lib/prisma";
import { describeRazorpayError, FIXTURE_KEY_ID, getRazorpay } from "@/lib/razorpay";
import { getSubscription } from "@/lib/subscription";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SCOPE = "billing-subscribe";

/** Records the pending checkout. Tier stays FREE: only the webhook grants PRO. */
async function saveCreated(ownerId: string, razorpaySubscriptionId: string) {
  const data = { tier: "FREE" as const, status: "CREATED" as const, razorpaySubscriptionId, cancelAtPeriodEnd: false };
  await prisma.subscription.upsert({ where: { ownerId }, create: { ownerId, ...data }, update: data });
}

export const POST = withErrors(async () => {
  const ownerId = await getRecruiterId();
  if (!ownerId) return fail("UNAUTHORIZED", "Unauthorized");

  const sub = await getSubscription(ownerId);
  if (sub.tier === "PRO") return fail("CONFLICT", "You are already on the Pro plan.");

  const razorpay = getRazorpay();
  if (!razorpay && !isFixtureMode()) return fail("NOT_CONFIGURED", "Payments are not set up yet.");

  // A checkout that was opened but not completed can be reused instead of creating another subscription.
  if (sub.status === "CREATED" && sub.razorpaySubscriptionId) {
    const keyId = razorpay ? (process.env.RAZORPAY_KEY_ID ?? "").trim() : FIXTURE_KEY_ID;
    logEvent(SCOPE, "reused", { ownerId, subscriptionId: sub.razorpaySubscriptionId });
    return ok<SubscribeResponseDto>({ subscriptionId: sub.razorpaySubscriptionId, keyId });
  }

  if (!razorpay) {
    const id = `sub_fixture_${createHash("sha256").update(ownerId).digest("hex").slice(0, 14)}`;
    await saveCreated(ownerId, id);
    logEvent(SCOPE, "created_fixture", { ownerId, subscriptionId: id });
    return ok<SubscribeResponseDto>({ subscriptionId: id, keyId: FIXTURE_KEY_ID });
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
  return ok<SubscribeResponseDto>({ subscriptionId, keyId: (process.env.RAZORPAY_KEY_ID ?? "").trim() });
});
