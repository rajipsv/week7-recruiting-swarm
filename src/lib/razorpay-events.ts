/**
 * Pure mapping from Razorpay webhook events to our Subscription state. No I/O.
 * The webhook route loads the current row, calls applyRazorpayEvent and writes `next` (when `changed`) and
 * `payment` (when present) in one transaction.
 */
import type { PlanTier, SubscriptionStatus } from "@prisma/client";

export type SubscriptionState = {
  tier: PlanTier;
  status: SubscriptionStatus;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  lastEventAt: Date | null;
};

export type RazorpayPaymentEntity = {
  id?: string;
  amount?: number | string;
  currency?: string;
  status?: string;
  subscription_id?: string | null;
  notes?: Record<string, unknown> | unknown[] | null;
};

export type RazorpaySubscriptionEntity = {
  id?: string;
  status?: string;
  customer_id?: string | null;
  current_start?: number | null;
  current_end?: number | null;
  notes?: Record<string, unknown> | unknown[] | null;
};

export type RazorpayEventPayload = {
  subscription?: { entity?: RazorpaySubscriptionEntity };
  payment?: { entity?: RazorpayPaymentEntity };
};

export type RazorpayWebhookEvent = { event: string; created_at: number; payload: RazorpayEventPayload };

export type PaymentRecord = { id: string; amountPaise: number; currency: string; status: string };

export type ApplyResult = { next: SubscriptionState; changed: boolean; payment?: PaymentRecord };

/** State used when the owner has no Subscription row yet. */
export const DEFAULT_SUBSCRIPTION_STATE: SubscriptionState = {
  tier: "FREE",
  status: "ACTIVE",
  currentPeriodStart: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  lastEventAt: null,
};

const unixToDate = (s: unknown): Date | null =>
  typeof s === "number" && Number.isFinite(s) && s > 0 ? new Date(s * 1000) : null;

/** Razorpay amounts are integer paise already. Anything non-integer is rounded so the DB never sees a float. */
function toPaise(amount: unknown): number | null {
  const n = typeof amount === "string" ? Number(amount) : amount;
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  return Math.round(n);
}

function paymentFrom(payload: RazorpayEventPayload, fallbackStatus: string): PaymentRecord | undefined {
  const p = payload?.payment?.entity;
  if (!p?.id) return undefined;
  const amountPaise = toPaise(p.amount);
  if (amountPaise === null) return undefined;
  return {
    id: p.id,
    amountPaise,
    currency: (p.currency ?? "INR").toUpperCase(),
    status: p.status ?? fallbackStatus,
  };
}

type Rule = {
  status: SubscriptionStatus;
  /** Tier to set; "keep" leaves prev.tier. */
  tier: PlanTier | "keep";
  /** Take current_start/current_end from the subscription entity. */
  period?: boolean;
  /** Force cancelAtPeriodEnd to this value; omitted keeps prev. */
  cancelAtPeriodEnd?: boolean;
  /** Return the payment entity (subscription.charged). */
  payment?: boolean;
};

const RULES: Record<string, Rule> = {
  "subscription.authenticated": { status: "AUTHENTICATED", tier: "keep" },
  "subscription.activated": { status: "ACTIVE", tier: "PRO", period: true },
  "subscription.resumed": { status: "ACTIVE", tier: "PRO", period: true },
  "subscription.charged": { status: "ACTIVE", tier: "PRO", period: true, payment: true },
  "subscription.pending": { status: "PENDING", tier: "keep" },
  "subscription.halted": { status: "HALTED", tier: "FREE" },
  "subscription.paused": { status: "PAUSED", tier: "FREE" },
  "subscription.cancelled": { status: "CANCELLED", tier: "FREE", cancelAtPeriodEnd: false },
  "subscription.completed": { status: "COMPLETED", tier: "FREE", cancelAtPeriodEnd: false },
  "subscription.expired": { status: "EXPIRED", tier: "FREE", cancelAtPeriodEnd: false },
};

/**
 * Applies one webhook event to the previous state.
 * - Unknown events → `changed: false`, no payment.
 * - `payment.failed` → `changed: false`, payment with status `failed`.
 * - Events strictly older than `prev.lastEventAt` → `changed: false` (state kept). A `subscription.charged` that
 *   arrives late still returns its `payment`: the money moved, and the Payment upsert is idempotent.
 *   Equal timestamps are applied (Razorpay often sends `.activated` and `.charged` with the same `created_at`).
 */
export function applyRazorpayEvent(prev: SubscriptionState, event: RazorpayWebhookEvent): ApplyResult {
  const name = event?.event;
  const payload: RazorpayEventPayload = event?.payload ?? {};

  if (name === "payment.failed") {
    const payment = paymentFrom(payload, "failed");
    return { next: prev, changed: false, ...(payment ? { payment: { ...payment, status: "failed" } } : {}) };
  }

  const rule = RULES[name];
  if (!rule) return { next: prev, changed: false };

  const payment = rule.payment ? paymentFrom(payload, "captured") : undefined;
  const eventAt = unixToDate(event.created_at);

  if (eventAt && prev.lastEventAt && eventAt.getTime() < prev.lastEventAt.getTime()) {
    return { next: prev, changed: false, ...(payment ? { payment } : {}) };
  }

  const sub = payload.subscription?.entity;
  const start = rule.period ? unixToDate(sub?.current_start) : null;
  const end = rule.period ? unixToDate(sub?.current_end) : null;

  const next: SubscriptionState = {
    tier: rule.tier === "keep" ? prev.tier : rule.tier,
    status: rule.status,
    currentPeriodStart: start ?? prev.currentPeriodStart,
    currentPeriodEnd: end ?? prev.currentPeriodEnd,
    cancelAtPeriodEnd: rule.cancelAtPeriodEnd ?? prev.cancelAtPeriodEnd,
    lastEventAt:
      eventAt && (!prev.lastEventAt || eventAt.getTime() > prev.lastEventAt.getTime()) ? eventAt : prev.lastEventAt,
  };
  return { next, changed: true, ...(payment ? { payment } : {}) };
}

/** Reads `notes.ownerId` from the subscription entity, then the payment entity. Razorpay sends `[]` for empty notes. */
export function ownerIdFromPayload(payload: RazorpayEventPayload | undefined): string | null {
  for (const notes of [payload?.subscription?.entity?.notes, payload?.payment?.entity?.notes]) {
    if (notes && !Array.isArray(notes)) {
      const v = (notes as Record<string, unknown>).ownerId;
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return null;
}

/** Subscription id from the subscription entity, falling back to the payment entity's `subscription_id`. */
export function subscriptionIdFromPayload(payload: RazorpayEventPayload | undefined): string | null {
  return payload?.subscription?.entity?.id ?? payload?.payment?.entity?.subscription_id ?? null;
}
