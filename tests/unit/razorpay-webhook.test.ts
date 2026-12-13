import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const m = {
    webhookEvent: { create: vi.fn() },
    subscription: { findUnique: vi.fn(), updateMany: vi.fn(), upsert: vi.fn(), create: vi.fn() },
    payment: { upsert: vi.fn(), findUnique: vi.fn() },
    plan: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  };
  // Interactive transaction: the callback receives the same mocked client.
  m.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(m));
  return m;
});
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import { POST } from "@/app/api/razorpay/webhook/route";

const SECRET = "whsec_test_unit";
const SUB_ID = "sub_test_Pro01ABCDEFGH";
const OWNER = "user_seed_free_limit";

const raw = (name: string) => readFileSync(join(process.cwd(), "fixtures", "razorpay", `${name}.json`), "utf8");
const sign = (body: string, secret = SECRET) => createHmac("sha256", secret).update(body).digest("hex");

function req(body: string, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/razorpay/webhook", { method: "POST", body, headers });
}
const signed = (name: string, eventId = `evt_${name}`) => {
  const body = raw(name);
  return req(body, { "x-razorpay-signature": sign(body), "x-razorpay-event-id": eventId });
};

const existingRow = {
  ownerId: OWNER,
  tier: "FREE",
  status: "CREATED",
  razorpaySubscriptionId: SUB_ID,
  razorpayCustomerId: null,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  lastEventAt: null,
};

let logs: string[];
beforeEach(() => {
  vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", SECRET);
  db.webhookEvent.create.mockReset().mockResolvedValue({});
  db.subscription.findUnique.mockReset().mockResolvedValue(existingRow);
  db.subscription.updateMany.mockReset().mockResolvedValue({ count: 1 });
  db.subscription.upsert.mockReset().mockResolvedValue({});
  db.payment.upsert.mockReset().mockResolvedValue({});
  db.payment.findUnique.mockReset().mockResolvedValue(null);
  db.subscription.create.mockReset().mockResolvedValue({});
  db.plan.findUnique.mockReset().mockResolvedValue(null);
  db.$transaction.mockClear();
  logs = [];
  vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(String(s)));
  vi.spyOn(console, "error").mockImplementation((s: string) => void logs.push(String(s)));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/razorpay/webhook", () => {
  it("returns 503 NOT_CONFIGURED without a webhook secret", async () => {
    vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", "");
    const res = await POST(signed("subscription.activated"));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "NOT_CONFIGURED" });
  });

  it("returns 401 on a bad signature and touches nothing", async () => {
    const body = raw("subscription.activated");
    const res = await POST(req(body, { "x-razorpay-signature": sign(body, "wrong") }));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "INVALID_SIGNATURE" });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.webhookEvent.create).not.toHaveBeenCalled();
  });

  it("returns 401 when the signature header is missing", async () => {
    const res = await POST(req(raw("subscription.activated")));
    expect(res.status).toBe(401);
  });

  it("activated: dedupes, then writes PRO/ACTIVE with the period in one transaction", async () => {
    const res = await POST(signed("subscription.activated", "evt_A1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, data: { result: "applied", status: "ACTIVE", tier: "PRO" } });

    expect(db.$transaction).toHaveBeenCalledOnce();
    const created = db.webhookEvent.create.mock.calls[0][0].data;
    expect(created).toMatchObject({ id: "evt_A1", event: "subscription.activated" });
    // the stored payload is ids only, no customer data
    expect(JSON.stringify(created.payload)).not.toContain("short_url");

    expect(db.subscription.findUnique).toHaveBeenCalledWith({ where: { razorpaySubscriptionId: SUB_ID } });
    const upd = db.subscription.updateMany.mock.calls[0][0];
    expect(upd.where.ownerId).toBe(OWNER);
    expect(upd.where.OR).toEqual([{ lastEventAt: null }, { lastEventAt: { lte: new Date(1797120300 * 1000) } }]);
    expect(upd.data).toMatchObject({
      tier: "PRO",
      status: "ACTIVE",
      currentPeriodStart: new Date(1797120300 * 1000),
      currentPeriodEnd: new Date((1797120300 + 31 * 86400) * 1000),
      lastEventAt: new Date(1797120300 * 1000),
      razorpaySubscriptionId: SUB_ID,
      razorpayCustomerId: "cust_test_Rec01ABCDEFG",
    });
    expect(db.payment.upsert).not.toHaveBeenCalled();
  });

  it("charged: writes state and upserts the Payment in integer paise", async () => {
    const res = await POST(signed("subscription.charged"));
    expect(res.status).toBe(200);
    expect(db.subscription.updateMany).toHaveBeenCalledOnce();
    const p = db.payment.upsert.mock.calls[0][0];
    expect(p.where).toEqual({ id: "pay_test_Charge01ABCD" });
    expect(p.create).toEqual({
      id: "pay_test_Charge01ABCD",
      amountPaise: 99900,
      currency: "INR",
      status: "captured",
      ownerId: OWNER,
      razorpaySubscriptionId: SUB_ID,
    });
    expect(Number.isInteger(p.create.amountPaise)).toBe(true);
  });

  it("halted downgrades to FREE", async () => {
    db.subscription.findUnique.mockResolvedValue({ ...existingRow, tier: "PRO", status: "PENDING", lastEventAt: new Date(1797120300 * 1000) });
    await POST(signed("subscription.halted"));
    expect(db.subscription.updateMany.mock.calls[0][0].data).toMatchObject({ tier: "FREE", status: "HALTED" });
  });

  it("payment.failed: records the failed payment, no state write (found via notes.ownerId)", async () => {
    db.subscription.findUnique.mockImplementation(async ({ where }: { where: Record<string, string> }) =>
      where.ownerId === OWNER ? { ...existingRow, tier: "PRO", status: "ACTIVE" } : null,
    );
    const res = await POST(signed("payment.failed"));
    expect(res.status).toBe(200);
    expect(db.subscription.updateMany).not.toHaveBeenCalled();
    expect(db.subscription.upsert).not.toHaveBeenCalled();
    expect(db.payment.upsert.mock.calls[0][0].create).toMatchObject({
      id: "pay_test_Failed01ABCD",
      status: "failed",
      amountPaise: 99900,
      ownerId: OWNER,
      razorpaySubscriptionId: SUB_ID,
    });
  });

  it("creates the Subscription by ownerId when no row exists but notes.ownerId is present", async () => {
    db.subscription.findUnique.mockResolvedValue(null);
    const res = await POST(signed("subscription.activated"));
    expect(res.status).toBe(200);
    expect(db.subscription.findUnique).toHaveBeenCalledWith({ where: { ownerId: OWNER } });
    const u = db.subscription.upsert.mock.calls[0][0];
    expect(u.where).toEqual({ ownerId: OWNER });
    expect(u.create).toMatchObject({ ownerId: OWNER, tier: "PRO", status: "ACTIVE", razorpaySubscriptionId: SUB_ID });
    expect(db.subscription.updateMany).not.toHaveBeenCalled();
  });

  it("ignores (200) an event with no matching subscription and no ownerId", async () => {
    db.subscription.findUnique.mockResolvedValue(null);
    const ev = JSON.parse(raw("subscription.activated"));
    ev.payload.subscription.entity.notes = [];
    const body = JSON.stringify(ev);
    const res = await POST(req(body, { "x-razorpay-signature": sign(body), "x-razorpay-event-id": "evt_x" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { result: "ignored", reason: "unknown_subscription" } });
    expect(db.subscription.updateMany).not.toHaveBeenCalled();
    expect(db.subscription.upsert).not.toHaveBeenCalled();
  });

  it("ignores late events for an owner's older subscription", async () => {
    db.subscription.findUnique.mockImplementation(async ({ where }: { where: Record<string, string> }) =>
      where.ownerId === OWNER ? { ...existingRow, razorpaySubscriptionId: "sub_newer" } : null,
    );
    const res = await POST(signed("subscription.cancelled"));
    expect(await res.json()).toMatchObject({ data: { result: "ignored", reason: "stale_subscription" } });
    expect(db.subscription.updateMany).not.toHaveBeenCalled();
  });

  it("out-of-order: an older event does not write state", async () => {
    db.subscription.findUnique.mockResolvedValue({
      ...existingRow,
      tier: "FREE",
      status: "HALTED",
      lastEventAt: new Date((1797120300 + 40 * 86400) * 1000),
    });
    const res = await POST(signed("subscription.activated"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { result: "applied", changed: false, status: "HALTED" } });
    expect(db.subscription.updateMany).not.toHaveBeenCalled();
  });

  it("duplicate event id: 200 { duplicate: true } without any state write", async () => {
    db.webhookEvent.create.mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }));
    const res = await POST(signed("subscription.charged"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { duplicate: true } });
    expect(db.subscription.findUnique).not.toHaveBeenCalled();
    expect(db.subscription.updateMany).not.toHaveBeenCalled();
    expect(db.subscription.upsert).not.toHaveBeenCalled();
    expect(db.payment.upsert).not.toHaveBeenCalled();
  });

  it("DB failure surfaces as 500 so Razorpay retries", async () => {
    db.subscription.updateMany.mockRejectedValue(new Error("connection reset"));
    const res = await POST(signed("subscription.activated"));
    expect(res.status).toBe(500);
  });

  it("returns 400 for a validly signed body that is not an event", async () => {
    const body = "not json";
    const res = await POST(req(body, { "x-razorpay-signature": sign(body) }));
    expect(res.status).toBe(400);
  });

  it("never logs the secret or customer contact details", async () => {
    await POST(signed("subscription.charged"));
    const all = logs.join("\n");
    expect(all).toContain("subscription.charged");
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain("recruiter@example.com");
    expect(all).not.toContain("+919000090000");
  });

  describe("order.paid (order mode)", () => {
    const PAID_AT = 1799798900;
    const DAY = 86400;
    const ORDER_PAY = "pay_test_Order01ABCDE";
    const orderRow = (over: Record<string, unknown> = {}) => ({
      ...existingRow,
      tier: "FREE",
      status: "ACTIVE",
      razorpaySubscriptionId: null,
      ...over,
    });
    const byOwner = (row: unknown) =>
      db.subscription.findUnique.mockImplementation(async ({ where }: { where: Record<string, string> }) =>
        where.ownerId === OWNER ? row : null,
      );

    it("Free owner: grants 30 days of PRO, records the payment unlinked from any subscription", async () => {
      byOwner(orderRow({ razorpaySubscriptionId: "sub_old_attempt" }));
      const res = await POST(signed("order.paid", "evt_O1"));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ data: { result: "applied", changed: true, tier: "PRO", status: "ACTIVE", paymentId: ORDER_PAY } });

      expect(db.payment.findUnique).toHaveBeenCalledWith({ where: { id: ORDER_PAY }, select: { status: true } });
      const upd = db.subscription.updateMany.mock.calls[0][0];
      // optimistic lock on the row as read, not the lastEventAt guard
      expect(upd.where).toEqual({ ownerId: OWNER, currentPeriodEnd: null, lastEventAt: null });
      expect(upd.data).toEqual({
        tier: "PRO",
        status: "ACTIVE",
        currentPeriodStart: new Date(PAID_AT * 1000),
        currentPeriodEnd: new Date((PAID_AT + 30 * DAY) * 1000),
        cancelAtPeriodEnd: false,
        lastEventAt: new Date(PAID_AT * 1000),
      });
      expect(db.payment.upsert.mock.calls[0][0].create).toEqual({
        id: ORDER_PAY,
        amountPaise: 99900,
        currency: "INR",
        status: "captured",
        ownerId: OWNER,
        razorpaySubscriptionId: null,
      });
      const stored = db.webhookEvent.create.mock.calls[0][0].data.payload;
      expect(stored).toMatchObject({ orderId: "order_test_Pro01ABCDEF", paymentId: ORDER_PAY, ownerId: OWNER });
    });

    it("Pro with a future end: extends from the current end", async () => {
      const end = new Date((PAID_AT + 5 * DAY) * 1000);
      const start = new Date((PAID_AT - 25 * DAY) * 1000);
      byOwner(orderRow({ tier: "PRO", currentPeriodStart: start, currentPeriodEnd: end, lastEventAt: start }));
      await POST(signed("order.paid"));
      const upd = db.subscription.updateMany.mock.calls[0][0];
      expect(upd.where).toEqual({ ownerId: OWNER, currentPeriodEnd: end, lastEventAt: start });
      expect(upd.data).toMatchObject({ currentPeriodStart: start, currentPeriodEnd: new Date((PAID_AT + 35 * DAY) * 1000) });
    });

    it("no Subscription row: creates one from notes.ownerId", async () => {
      db.subscription.findUnique.mockResolvedValue(null);
      const res = await POST(signed("order.paid"));
      expect(res.status).toBe(200);
      expect(db.subscription.create.mock.calls[0][0].data).toMatchObject({ ownerId: OWNER, tier: "PRO", status: "ACTIVE" });
      expect(db.subscription.upsert).not.toHaveBeenCalled();
    });

    it("double-credit guard: an already recorded payment id does not extend again (200, logged)", async () => {
      byOwner(orderRow({ tier: "PRO", currentPeriodEnd: new Date((PAID_AT + 30 * DAY) * 1000) }));
      db.payment.findUnique.mockResolvedValue({ status: "captured" });
      const res = await POST(signed("order.paid", "evt_resent_with_new_id"));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ data: { result: "ignored", reason: "payment_already_credited" } });
      expect(db.subscription.updateMany).not.toHaveBeenCalled();
      expect(db.subscription.create).not.toHaveBeenCalled();
      expect(db.payment.upsert).not.toHaveBeenCalled();
      expect(db.$transaction).toHaveBeenCalledOnce(); // the check runs inside the transaction
      expect(logs.join("\n")).toContain("payment_already_credited");
    });

    it("a payment previously recorded as failed is still credited when it is paid", async () => {
      byOwner(orderRow());
      db.payment.findUnique.mockResolvedValue({ status: "failed" });
      await POST(signed("order.paid"));
      expect(db.subscription.updateMany).toHaveBeenCalledOnce();
    });

    it("wrong amount: records the payment, no state write", async () => {
      byOwner(orderRow());
      const ev = JSON.parse(raw("order.paid"));
      ev.payload.order.entity.amount_paid = 100;
      ev.payload.payment.entity.amount = 100;
      const body = JSON.stringify(ev);
      const res = await POST(req(body, { "x-razorpay-signature": sign(body), "x-razorpay-event-id": "evt_cheap" }));
      expect(await res.json()).toMatchObject({ data: { result: "applied", changed: false, tier: "FREE" } });
      expect(db.subscription.updateMany).not.toHaveBeenCalled();
      expect(db.payment.upsert.mock.calls[0][0].create).toMatchObject({ id: ORDER_PAY, amountPaise: 100 });
    });

    it("price comes from the Plan row when present", async () => {
      byOwner(orderRow());
      db.plan.findUnique.mockResolvedValue({ tier: "PRO", name: "Pro", pricePaise: 149_900, currency: "INR", monthlyTokenQuota: 1, razorpayPlanId: null });
      await POST(signed("order.paid"));
      expect(db.subscription.updateMany).not.toHaveBeenCalled();
      expect(db.payment.upsert).toHaveBeenCalledOnce();
    });

    it("a concurrent change to the row fails the transaction (5xx) so Razorpay retries", async () => {
      byOwner(orderRow());
      db.subscription.updateMany.mockResolvedValue({ count: 0 });
      const res = await POST(signed("order.paid"));
      expect(res.status).toBe(500);
      expect(db.payment.upsert).not.toHaveBeenCalled();
    });

    it("never logs customer contact details", async () => {
      byOwner(orderRow());
      await POST(signed("order.paid"));
      const all = logs.join("\n");
      expect(all).toContain("order.paid");
      expect(all).not.toContain(SECRET);
      expect(all).not.toContain("recruiter@example.com");
      expect(all).not.toContain("+919000090000");
      expect(all).not.toContain("recruiter@okaxis");
    });
  });
});
