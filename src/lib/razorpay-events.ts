/**
 * Pure mapping from Razorpay webhook events to our Subscription state. No I/O.
 * The webhook route loads the current row, calls applyRazorpayEvent and writes `next` (when `changed`) and
 * `payment` (when present) in one transaction.
 */
import type { PlanTier, SubscriptionStatus } from "@prisma/client";
import { PLAN_DEFAULTS, PRO_ORDER_DAYS } from "@/lib/plans";

/** Statuses that keep a PRO row's benefits (PENDING = Razorpay is still retrying a renewal). */
export const PRO_STATUSES: ReadonlySet<SubscriptionStatus> = new Set<SubscriptionStatus>([
  "ACTIVE",
  "AUTHENTICATED",
  "PENDING",
]);

/** Purpose tag in an order's notes that marks it as "buy N days of Pro". */
export const ORDER_PURPOSE_PRO_DAYS = "pro_days";

const DAY_MS = 86_400_000;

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

export type RazorpayOrderEntity = {
  id?: string;
  amount?: number | string;
  amount_paid?: number | string;
  currency?: string;
  status?: string;
  notes?: Record<string, unknown> | unknown[] | null;
};

export type RazorpayEventPayload = {
  subscription?: { entity?: RazorpaySubscriptionEntity };
  payment?: { entity?: RazorpayPaymentEntity };
  order?: { entity?: RazorpayOrderEntity };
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

export type ApplyOptions = {
  /** Minimum `amount_paid` (paise) for an order.paid to grant Pro. Defaults to PLAN_DEFAULTS.PRO.pricePaise. */
  proPricePaise?: number;
};

const notesOf = (n: unknown): Record<string, unknown> | null =>
  n && typeof n === "object" && !Array.isArray(n) ? (n as Record<string, unknown>) : null;

/**
 * `order.paid` (one-time "order" mode). Always returns the payment record (amount = payment.entity.amount).
 * Grants Pro only when notes.purpose === "pro_days" and amount_paid >= the Pro price; anything else records
 * the payment without changing state. Extends from the current end while Pro is still running at `eventAt`,
 * otherwise starts at `eventAt`.
 *
 * Unlike subscription events, an order.paid older than `prev.lastEventAt` is still applied: each one is a
 * separate purchase that only ever extends Pro, so dropping a late one would lose paid days. `lastEventAt`
 * never moves backwards. The webhook route guards against crediting the same payment twice.
 */
function applyOrderPaid(prev: SubscriptionState, event: RazorpayWebhookEvent, opts: ApplyOptions): ApplyResult {
  const payload: RazorpayEventPayload = event.payload ?? {};
  const payment = paymentFrom(payload, "captured");
  const withPayment = (r: Omit<ApplyResult, "payment">): ApplyResult => (payment ? { ...r, payment } : r);

  const order = payload.order?.entity;
  const notes = notesOf(order?.notes);
  const amountPaid = toPaise(order?.amount_paid);
  const price = opts.proPricePaise ?? PLAN_DEFAULTS.PRO.pricePaise;
  const eventAt = unixToDate(event.created_at);
  // The price check covers exactly PRO_ORDER_DAYS, so notes.days is informational and never trusted for length.
  const days = PRO_ORDER_DAYS;

  if (notes?.purpose !== ORDER_PURPOSE_PRO_DAYS || amountPaid === null || amountPaid < price || !eventAt) {
    return withPayment({ next: prev, changed: false });
  }

  const running =
    prev.tier === "PRO" &&
    PRO_STATUSES.has(prev.status) &&
    !!prev.currentPeriodEnd &&
    prev.currentPeriodEnd.getTime() > eventAt.getTime();
  const base = running ? prev.currentPeriodEnd! : eventAt;
  const next: SubscriptionState = {
    tier: "PRO",
    status: "ACTIVE",
    currentPeriodStart: running ? (prev.currentPeriodStart ?? eventAt) : eventAt,
    currentPeriodEnd: new Date(base.getTime() + days * DAY_MS),
    cancelAtPeriodEnd: false,
    lastEventAt: !prev.lastEventAt || eventAt.getTime() > prev.lastEventAt.getTime() ? eventAt : prev.lastEventAt,
  };
  return withPayment({ next, changed: true });
}

/**
 * Applies one webhook event to the previous state.
 * - Unknown events (incl. `payment.captured`) → `changed: false`, no payment.
 * - `payment.failed` → `changed: false`, payment with status `failed`.
 * - `order.paid` → see applyOrderPaid.
 * - Events strictly older than `prev.lastEventAt` → `changed: false` (state kept). A `subscription.charged` that
 *   arrives late still returns its `payment`: the money moved, and the Payment upsert is idempotent.
 *   Equal timestamps are applied (Razorpay often sends `.activated` and `.charged` with the same `created_at`).
 */
export function applyRazorpayEvent(
  prev: SubscriptionState,
  event: RazorpayWebhookEvent,
  opts: ApplyOptions = {},
): ApplyResult {
  const name = event?.event;
  const payload: RazorpayEventPayload = event?.payload ?? {};

  if (name === "order.paid") return applyOrderPaid(prev, event, opts);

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

/**
 * Reads `notes.ownerId` from the subscription entity, then the order entity, then the payment entity.
 * Razorpay sends `[]` for empty notes.
 */
export function ownerIdFromPayload(payload: RazorpayEventPayload | undefined): string | null {
  for (const n of [payload?.subscription?.entity?.notes, payload?.order?.entity?.notes, payload?.payment?.entity?.notes]) {
    const v = notesOf(n)?.ownerId;
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

/** Order id from the order entity (order.paid). */
export function orderIdFromPayload(payload: RazorpayEventPayload | undefined): string | null {
  return payload?.order?.entity?.id ?? null;
}

/** Subscription id from the subscription entity, falling back to the payment entity's `subscription_id`. */
export function subscriptionIdFromPayload(payload: RazorpayEventPayload | undefined): string | null {
  return payload?.subscription?.entity?.id ?? payload?.payment?.entity?.subscription_id ?? null;
}
