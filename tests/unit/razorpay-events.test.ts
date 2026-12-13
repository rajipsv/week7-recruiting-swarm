import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyRazorpayEvent,
  DEFAULT_SUBSCRIPTION_STATE,
  ownerIdFromPayload,
  subscriptionIdFromPayload,
  type RazorpayWebhookEvent,
  type SubscriptionState,
} from "@/lib/razorpay-events";

const fixture = (name: string): RazorpayWebhookEvent =>
  JSON.parse(readFileSync(join(process.cwd(), "fixtures", "razorpay", `${name}.json`), "utf8"));

const T0 = 1797120000;
const d = (unix: number) => new Date(unix * 1000);

const proActive: SubscriptionState = {
  tier: "PRO",
  status: "ACTIVE",
  currentPeriodStart: d(T0),
  currentPeriodEnd: d(T0 + 30 * 86400),
  cancelAtPeriodEnd: false,
  lastEventAt: d(T0),
};

const subEvent = (event: string, created_at = T0 + 100, entity: Record<string, unknown> = {}): RazorpayWebhookEvent => ({
  event,
  created_at,
  payload: { subscription: { entity: { id: "sub_x", current_start: T0 + 100, current_end: T0 + 100 + 31 * 86400, ...entity } } },
});

describe("applyRazorpayEvent mapping", () => {
  it("authenticated -> AUTHENTICATED, tier unchanged", () => {
    const r = applyRazorpayEvent(DEFAULT_SUBSCRIPTION_STATE, subEvent("subscription.authenticated"));
    expect(r.changed).toBe(true);
    expect(r.next).toMatchObject({ status: "AUTHENTICATED", tier: "FREE", lastEventAt: d(T0 + 100) });
    expect(r.next.currentPeriodStart).toBeNull();
    expect(r.payment).toBeUndefined();
  });

  it.each(["subscription.activated", "subscription.resumed", "subscription.charged"])(
    "%s -> ACTIVE + PRO with period from the entity",
    (name) => {
      const prev: SubscriptionState = { ...DEFAULT_SUBSCRIPTION_STATE, status: "PAUSED" };
      const r = applyRazorpayEvent(prev, subEvent(name));
      expect(r.changed).toBe(true);
      expect(r.next).toEqual({
        tier: "PRO",
        status: "ACTIVE",
        currentPeriodStart: d(T0 + 100),
        currentPeriodEnd: d(T0 + 100 + 31 * 86400),
        cancelAtPeriodEnd: false,
        lastEventAt: d(T0 + 100),
      });
    },
  );

  it("activated keeps the previous period when the entity has none", () => {
    const r = applyRazorpayEvent(proActive, subEvent("subscription.activated", T0 + 100, { current_start: null, current_end: null }));
    expect(r.next.currentPeriodStart).toEqual(proActive.currentPeriodStart);
    expect(r.next.currentPeriodEnd).toEqual(proActive.currentPeriodEnd);
  });

  it("charged keeps cancelAtPeriodEnd and returns the payment in integer paise", () => {
    const r = applyRazorpayEvent({ ...proActive, cancelAtPeriodEnd: true }, fixture("subscription.charged"));
    expect(r.next.cancelAtPeriodEnd).toBe(true);
    expect(r.payment).toEqual({ id: "pay_test_Charge01ABCD", amountPaise: 99900, currency: "INR", status: "captured" });
    expect(Number.isInteger(r.payment?.amountPaise)).toBe(true);
  });

  it("charged with a non-integer or string amount still yields integer paise", () => {
    const ev = fixture("subscription.charged");
    (ev.payload.payment!.entity as Record<string, unknown>).amount = "99900";
    expect(applyRazorpayEvent(proActive, ev).payment?.amountPaise).toBe(99900);
    (ev.payload.payment!.entity as Record<string, unknown>).amount = 99899.6;
    const p = applyRazorpayEvent(proActive, ev).payment;
    expect(p?.amountPaise).toBe(99900);
    expect(Number.isInteger(p?.amountPaise)).toBe(true);
  });

  it("charged without a payment entity changes state but returns no payment", () => {
    const r = applyRazorpayEvent(DEFAULT_SUBSCRIPTION_STATE, subEvent("subscription.charged"));
    expect(r.changed).toBe(true);
    expect(r.payment).toBeUndefined();
  });

  it("pending -> PENDING, keeps PRO", () => {
    const r = applyRazorpayEvent(proActive, fixture("subscription.pending"));
    expect(r.changed).toBe(true);
    expect(r.next).toMatchObject({ status: "PENDING", tier: "PRO" });
    expect(r.next.currentPeriodStart).toEqual(proActive.currentPeriodStart);
  });

  it("halted -> HALTED + FREE", () => {
    const r = applyRazorpayEvent(proActive, fixture("subscription.halted"));
    expect(r.next).toMatchObject({ status: "HALTED", tier: "FREE" });
  });

  it("paused -> PAUSED + FREE", () => {
    const r = applyRazorpayEvent(proActive, subEvent("subscription.paused"));
    expect(r.next).toMatchObject({ status: "PAUSED", tier: "FREE" });
  });

  it.each([
    ["subscription.cancelled", "CANCELLED"],
    ["subscription.completed", "COMPLETED"],
    ["subscription.expired", "EXPIRED"],
  ])("%s -> %s + FREE and clears cancelAtPeriodEnd", (name, status) => {
    const r = applyRazorpayEvent({ ...proActive, cancelAtPeriodEnd: true }, subEvent(name));
    expect(r.changed).toBe(true);
    expect(r.next).toMatchObject({ status, tier: "FREE", cancelAtPeriodEnd: false });
  });

  it("payment.failed: no state change, returns a failed payment", () => {
    const r = applyRazorpayEvent(proActive, fixture("payment.failed"));
    expect(r.changed).toBe(false);
    expect(r.next).toBe(proActive);
    expect(r.payment).toEqual({ id: "pay_test_Failed01ABCD", amountPaise: 99900, currency: "INR", status: "failed" });
  });

  it("unknown event: changed false, no payment", () => {
    const r = applyRazorpayEvent(proActive, { event: "order.paid", created_at: T0 + 999, payload: {} });
    expect(r).toEqual({ next: proActive, changed: false });
  });
});

describe("applyRazorpayEvent ordering", () => {
  it("ignores an event older than lastEventAt", () => {
    const prev = { ...proActive, lastEventAt: d(T0 + 500) };
    const r = applyRazorpayEvent(prev, subEvent("subscription.halted", T0 + 400));
    expect(r.changed).toBe(false);
    expect(r.next).toBe(prev);
  });

  it("still returns the payment of a late charged event without changing state", () => {
    const prev = { ...proActive, status: "CANCELLED" as const, tier: "FREE" as const, lastEventAt: d(T0 + 10 * 86400) };
    const r = applyRazorpayEvent(prev, fixture("subscription.charged"));
    expect(r.changed).toBe(false);
    expect(r.next).toBe(prev);
    expect(r.payment?.id).toBe("pay_test_Charge01ABCD");
  });

  it("applies an event with the same created_at (activated + charged arrive together)", () => {
    const prev = { ...DEFAULT_SUBSCRIPTION_STATE, lastEventAt: d(T0 + 100) };
    const r = applyRazorpayEvent(prev, subEvent("subscription.activated", T0 + 100));
    expect(r.changed).toBe(true);
    expect(r.next.lastEventAt).toEqual(d(T0 + 100));
  });

  it("a fixture sequence ends in the expected state", () => {
    let s = DEFAULT_SUBSCRIPTION_STATE;
    for (const name of ["subscription.activated", "subscription.charged", "subscription.pending", "subscription.halted"]) {
      s = applyRazorpayEvent(s, fixture(name)).next;
    }
    expect(s).toMatchObject({ tier: "FREE", status: "HALTED" });
    // a late activated is ignored
    expect(applyRazorpayEvent(s, fixture("subscription.activated")).changed).toBe(false);
  });
});

describe("payload helpers", () => {
  it("reads ownerId from subscription notes, then payment notes; [] notes are empty", () => {
    expect(ownerIdFromPayload(fixture("subscription.activated").payload)).toBe("user_seed_free_limit");
    expect(ownerIdFromPayload(fixture("payment.failed").payload)).toBe("user_seed_free_limit");
    expect(ownerIdFromPayload({ subscription: { entity: { notes: [] } } })).toBeNull();
    expect(ownerIdFromPayload(undefined)).toBeNull();
  });

  it("reads the subscription id from the subscription or payment entity", () => {
    expect(subscriptionIdFromPayload(fixture("subscription.charged").payload)).toBe("sub_test_Pro01ABCDEFGH");
    expect(subscriptionIdFromPayload({ payment: { entity: { subscription_id: "sub_p" } } })).toBe("sub_p");
    expect(subscriptionIdFromPayload(fixture("payment.failed").payload)).toBeNull();
  });
});
