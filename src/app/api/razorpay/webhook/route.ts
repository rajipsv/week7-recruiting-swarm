import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { fail, ok, withErrors } from "@/lib/api";
import { isRazorpayWebhookConfigured } from "@/lib/env";
import { logEvent } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { verifyWebhookSignature } from "@/lib/razorpay";
import {
  applyRazorpayEvent,
  DEFAULT_SUBSCRIPTION_STATE,
  orderIdFromPayload,
  ownerIdFromPayload,
  subscriptionIdFromPayload,
  type RazorpayWebhookEvent,
  type SubscriptionState,
} from "@/lib/razorpay-events";
import { getPlan } from "@/lib/subscription";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SCOPE = "razorpay-webhook";

type Outcome =
  | { result: "duplicate" }
  | { result: "ignored"; reason: string }
  | { result: "applied"; ownerId: string; changed: boolean; status: string; tier: string; paymentId?: string };

const isUniqueViolation = (err: unknown) =>
  !!err && typeof err === "object" && (err as { code?: unknown }).code === "P2002";

class Duplicate extends Error {}

/** A concurrent write moved the row under an order.paid credit: roll back (dedupe row too) so Razorpay retries. */
class ConcurrentCredit extends Error {
  constructor() {
    super("Subscription changed concurrently while crediting an order; retry");
  }
}

/**
 * Public. Razorpay retries anything that is not 2xx, so every verified event gets a 200 (applied, ignored or
 * duplicate). Only DB failures surface as 5xx (via withErrors), and then the dedupe row is rolled back too, so the
 * retry is processed normally.
 */
export const POST = withErrors(async (req: Request) => {
  if (!isRazorpayWebhookConfigured()) return fail("NOT_CONFIGURED", "Razorpay webhook not configured");

  const raw = await req.text();
  const secret = (process.env.RAZORPAY_WEBHOOK_SECRET ?? "").trim();
  if (!verifyWebhookSignature(raw, req.headers.get("x-razorpay-signature"), secret)) {
    logEvent(SCOPE, "invalid_signature");
    return fail("INVALID_SIGNATURE", "invalid signature");
  }

  let event: RazorpayWebhookEvent;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { event?: unknown }).event !== "string") {
      return fail("VALIDATION_FAILED", "invalid event");
    }
    event = parsed as RazorpayWebhookEvent;
  } catch {
    return fail("VALIDATION_FAILED", "invalid json");
  }

  const eventId =
    req.headers.get("x-razorpay-event-id")?.trim() || `body_${createHash("sha256").update(raw).digest("hex")}`;
  const subscriptionId = subscriptionIdFromPayload(event.payload);
  const noteOwnerId = ownerIdFromPayload(event.payload);
  const paymentEntityId = event.payload?.payment?.entity?.id ?? null;
  const orderId = orderIdFromPayload(event.payload);
  const isOrderPaid = event.event === "order.paid";
  const eventAt = typeof event.created_at === "number" ? new Date(event.created_at * 1000) : null;
  const ids = { eventId, event: event.event, subscriptionId, orderId, paymentId: paymentEntityId };
  // The Pro price an order must cover; read before the transaction (Plan row, else PLAN_DEFAULTS).
  const proPricePaise = isOrderPaid ? (await getPlan("PRO")).pricePaise : undefined;

  let outcome: Outcome;
  try {
    outcome = await prisma.$transaction(async (tx): Promise<Outcome> => {
      // Dedupe first: a replay fails here with P2002 before any state is touched. Only ids are stored, no PII.
      try {
        await tx.webhookEvent.create({
          data: {
            id: eventId,
            event: event.event,
            payload: {
              created_at: event.created_at ?? null,
              subscriptionId,
              orderId,
              paymentId: paymentEntityId,
              ownerId: noteOwnerId,
            } satisfies Prisma.InputJsonObject,
          },
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw new Duplicate();
        throw err;
      }

      let row = subscriptionId
        ? await tx.subscription.findUnique({ where: { razorpaySubscriptionId: subscriptionId } })
        : null;
      if (!row && noteOwnerId) {
        row = await tx.subscription.findUnique({ where: { ownerId: noteOwnerId } });
        // The owner has moved on to a newer subscription: late events for the old one must not touch it.
        if (row?.razorpaySubscriptionId && subscriptionId && row.razorpaySubscriptionId !== subscriptionId) {
          return { result: "ignored", reason: "stale_subscription" };
        }
      }
      const ownerId = row?.ownerId ?? noteOwnerId;
      if (!ownerId) return { result: "ignored", reason: "unknown_subscription" };

      const prev: SubscriptionState = row
        ? {
            tier: row.tier,
            status: row.status,
            currentPeriodStart: row.currentPeriodStart,
            currentPeriodEnd: row.currentPeriodEnd,
            cancelAtPeriodEnd: row.cancelAtPeriodEnd,
            lastEventAt: row.lastEventAt,
          }
        : DEFAULT_SUBSCRIPTION_STATE;
      const { next, changed, payment } = applyRazorpayEvent(prev, event, { proPricePaise });
      // An order payment is not part of any subscription, even if the row still holds an old subscription id.
      const linkedSubId = isOrderPaid ? null : (subscriptionId ?? row?.razorpaySubscriptionId ?? null);

      // Double-credit guard: the same payment can arrive under several event ids (e.g. a webhook re-sent
      // from the dashboard). If it is already recorded (and not as failed), it was already credited.
      if (isOrderPaid && payment) {
        const existing = await tx.payment.findUnique({ where: { id: payment.id }, select: { status: true } });
        if (existing && existing.status !== "failed") {
          return { result: "ignored", reason: "payment_already_credited" };
        }
      }

      if (changed && isOrderPaid) {
        // order.paid extends from the row as read; if anything moved it since, retry instead of losing days.
        const data = { ...next };
        if (row) {
          const res = await tx.subscription.updateMany({
            where: { ownerId, currentPeriodEnd: row.currentPeriodEnd, lastEventAt: row.lastEventAt },
            data,
          });
          if (res.count !== 1) throw new ConcurrentCredit();
        } else {
          try {
            await tx.subscription.create({ data: { ownerId, ...data } });
          } catch (err) {
            if (isUniqueViolation(err)) throw new ConcurrentCredit();
            throw err;
          }
        }
      } else if (changed) {
        const customerId = event.payload?.subscription?.entity?.customer_id ?? undefined;
        const data = {
          ...next,
          ...(subscriptionId ? { razorpaySubscriptionId: subscriptionId } : {}),
          ...(customerId ? { razorpayCustomerId: customerId } : {}),
        };
        if (row) {
          // Guarded write: a newer event committed concurrently wins.
          await tx.subscription.updateMany({
            where: {
              ownerId,
              ...(eventAt ? { OR: [{ lastEventAt: null }, { lastEventAt: { lte: eventAt } }] } : {}),
            },
            data,
          });
        } else {
          await tx.subscription.upsert({ where: { ownerId }, create: { ownerId, ...data }, update: data });
        }
      }

      if (payment) {
        await tx.payment.upsert({
          where: { id: payment.id },
          create: { ...payment, ownerId, razorpaySubscriptionId: linkedSubId },
          update: { status: payment.status, amountPaise: payment.amountPaise, currency: payment.currency },
        });
      }

      return {
        result: "applied",
        ownerId,
        changed,
        status: next.status,
        tier: next.tier,
        ...(payment ? { paymentId: payment.id } : {}),
      };
    });
  } catch (err) {
    if (err instanceof Duplicate || isUniqueViolation(err)) {
      logEvent(SCOPE, "duplicate", ids);
      return ok({ duplicate: true });
    }
    throw err;
  }

  logEvent(SCOPE, outcome.result, { ...ids, ...outcome });
  return ok(outcome);
});
