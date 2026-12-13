import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  getRecruiterId: vi.fn(),
  getSubscription: vi.fn(),
  upsert: vi.fn(),
  update: vi.fn(),
  findUnique: vi.fn(),
  getPlan: vi.fn(),
  ordersCreate: vi.fn(),
  subscriptionsCreate: vi.fn(),
  subscriptionsCancel: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getRecruiterId: m.getRecruiterId }));
vi.mock("@/lib/subscription", () => ({ getSubscription: m.getSubscription, getPlan: m.getPlan }));
vi.mock("razorpay", () => ({
  default: class {
    orders = { create: m.ordersCreate };
    subscriptions = { create: m.subscriptionsCreate, cancel: m.subscriptionsCancel };
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { subscription: { upsert: m.upsert, update: m.update, findUnique: m.findUnique } },
}));

import { POST as subscribe } from "@/app/api/billing/subscribe/route";
import { POST as verify } from "@/app/api/billing/verify/route";
import { POST as cancel } from "@/app/api/billing/cancel/route";
import { FIXTURE_KEY_ID, FIXTURE_KEY_SECRET } from "@/lib/razorpay";

const free = { tier: "FREE", status: "ACTIVE", razorpaySubscriptionId: null, cancelAtPeriodEnd: false, periodEnd: new Date() };
const pro = { ...free, tier: "PRO", razorpaySubscriptionId: "sub_fixture_abc" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("RAZORPAY_KEY_ID", "");
  vi.stubEnv("RAZORPAY_KEY_SECRET", "");
  vi.stubEnv("RAZORPAY_PRO_PLAN_ID", "plan_test_pro"); // subscription mode unless a test clears it
  vi.stubEnv("FIXTURE_MODE", "1");
  m.getRecruiterId.mockResolvedValue("user_1");
  m.getSubscription.mockResolvedValue(free);
  m.getPlan.mockResolvedValue({ tier: "PRO", name: "Pro", pricePaise: 99_900, currency: "INR", monthlyTokenQuota: 5_000_000, razorpayPlanId: null });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const live = () => {
  vi.stubEnv("FIXTURE_MODE", "0");
  vi.stubEnv("RAZORPAY_KEY_ID", "rzp_test_live_key");
  vi.stubEnv("RAZORPAY_KEY_SECRET", "live_secret_value");
};
const orderMode = () => vi.stubEnv("RAZORPAY_PRO_PLAN_ID", "");

describe("POST /api/billing/subscribe (subscription mode)", () => {
  it("401 without a session", async () => {
    m.getRecruiterId.mockResolvedValue(null);
    expect((await subscribe()).status).toBe(401);
  });

  it("409 CONFLICT when already Pro", async () => {
    m.getSubscription.mockResolvedValue(pro);
    const res = await subscribe();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONFLICT" });
  });

  it("503 NOT_CONFIGURED outside fixture mode without keys", async () => {
    vi.stubEnv("FIXTURE_MODE", "0");
    const res = await subscribe();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "NOT_CONFIGURED" });
  });

  it("fixture mode: fake sub_fixture_ id, CREATED row, tier stays FREE", async () => {
    const res = await subscribe();
    const body = await res.json();
    expect(body.data.mode).toBe("subscription");
    expect(body.data.subscriptionId).toMatch(/^sub_fixture_/);
    expect(body.data.keyId).toBe(FIXTURE_KEY_ID);
    const u = m.upsert.mock.calls[0][0];
    expect(u.create).toMatchObject({ ownerId: "user_1", tier: "FREE", status: "CREATED", razorpaySubscriptionId: body.data.subscriptionId });
  });

  it("live: creates a Razorpay subscription with the plan id and returns mode subscription", async () => {
    live();
    m.subscriptionsCreate.mockResolvedValue({ id: "sub_live_1" });
    const res = await subscribe();
    expect(await res.json()).toEqual({
      success: true,
      data: { mode: "subscription", subscriptionId: "sub_live_1", keyId: "rzp_test_live_key" },
    });
    expect(m.subscriptionsCreate).toHaveBeenCalledWith({ plan_id: "plan_test_pro", total_count: 12, customer_notify: 1, notes: { ownerId: "user_1" } });
    expect(m.ordersCreate).not.toHaveBeenCalled();
  });
});

describe("POST /api/billing/subscribe (order mode)", () => {
  beforeEach(orderMode);

  it("fixture mode: deterministic order_fixture_ id, no Subscription write", async () => {
    const a = await (await subscribe()).json();
    const b = await (await subscribe()).json();
    expect(a.data).toEqual({ mode: "order", orderId: expect.stringMatching(/^order_fixture_[0-9a-f]{14}$/), amountPaise: 99_900, currency: "INR", keyId: FIXTURE_KEY_ID });
    expect(b.data.orderId).toBe(a.data.orderId);
    expect(m.upsert).not.toHaveBeenCalled();
    expect(m.update).not.toHaveBeenCalled();
  });

  it("is allowed while already Pro (it extends)", async () => {
    m.getSubscription.mockResolvedValue(pro);
    const res = await subscribe();
    expect(res.status).toBe(200);
    expect((await res.json()).data.mode).toBe("order");
  });

  it("503 NOT_CONFIGURED outside fixture mode without keys", async () => {
    vi.stubEnv("FIXTURE_MODE", "0");
    expect((await subscribe()).status).toBe(503);
  });

  it("live: creates a Razorpay order for the Pro price with pro_days notes", async () => {
    live();
    m.ordersCreate.mockResolvedValue({ id: "order_live_1" });
    const res = await subscribe();
    expect(await res.json()).toEqual({
      success: true,
      data: { mode: "order", orderId: "order_live_1", amountPaise: 99_900, currency: "INR", keyId: "rzp_test_live_key" },
    });
    const arg = m.ordersCreate.mock.calls[0][0];
    expect(arg).toMatchObject({ amount: 99_900, currency: "INR", notes: { ownerId: "user_1", purpose: "pro_days", days: "30" } });
    expect(arg.receipt).toMatch(/^pro_[0-9a-f]{12}_\d+$/);
    expect(arg.receipt.length).toBeLessThanOrEqual(40);
    expect(arg.receipt).not.toContain("user_1");
    expect(m.subscriptionsCreate).not.toHaveBeenCalled();
  });

  it("live: uses the Plan row price", async () => {
    live();
    m.getPlan.mockResolvedValue({ tier: "PRO", name: "Pro", pricePaise: 49_900, currency: "INR", monthlyTokenQuota: 1, razorpayPlanId: null });
    m.ordersCreate.mockResolvedValue({ id: "order_live_2" });
    await subscribe();
    expect(m.ordersCreate.mock.calls[0][0].amount).toBe(49_900);
  });

  it("live: 502 when Razorpay rejects, without logging the key secret", async () => {
    live();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    m.ordersCreate.mockRejectedValue({ statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "bad" } });
    const res = await subscribe();
    expect(res.status).toBe(502);
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain("live_secret_value");
  });
});

describe("POST /api/billing/verify", () => {
  const vreq = (b: unknown) => new Request("http://x/api/billing/verify", { method: "POST", body: JSON.stringify(b) });
  const sig = (p: string, s: string) => createHmac("sha256", FIXTURE_KEY_SECRET).update(`${p}|${s}`).digest("hex");

  it("verifies a valid signature for the owner's subscription without changing the tier", async () => {
    m.findUnique.mockResolvedValue({ razorpaySubscriptionId: "sub_fixture_abc" });
    const res = await verify(vreq({ razorpay_payment_id: "pay_1", razorpay_subscription_id: "sub_fixture_abc", razorpay_signature: sig("pay_1", "sub_fixture_abc") }));
    expect(await res.json()).toEqual({ success: true, data: { verified: true } });
    expect(m.upsert).not.toHaveBeenCalled();
    expect(m.update).not.toHaveBeenCalled();
  });

  it("401 INVALID_SIGNATURE on a bad signature", async () => {
    const res = await verify(vreq({ razorpay_payment_id: "pay_1", razorpay_subscription_id: "sub_fixture_abc", razorpay_signature: "00".repeat(32) }));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "INVALID_SIGNATURE" });
  });

  it("400 on a bad body", async () => {
    expect((await verify(vreq({}))).status).toBe(400);
  });

  it("order shape: verifies HMAC of order_id|payment_id without touching the DB", async () => {
    const res = await verify(vreq({ razorpay_order_id: "order_1", razorpay_payment_id: "pay_1", razorpay_signature: sig("order_1", "pay_1") }));
    expect(await res.json()).toEqual({ success: true, data: { verified: true } });
    expect(m.findUnique).not.toHaveBeenCalled();
    expect(m.upsert).not.toHaveBeenCalled();
    expect(m.update).not.toHaveBeenCalled();
  });

  it("order shape: 401 when the signature was made for payment|order (wrong order)", async () => {
    const res = await verify(vreq({ razorpay_order_id: "order_1", razorpay_payment_id: "pay_1", razorpay_signature: sig("pay_1", "order_1") }));
    expect(res.status).toBe(401);
  });
});

describe("POST /api/billing/cancel", () => {
  it("409 when not Pro", async () => {
    expect((await cancel()).status).toBe(409);
  });

  it("fixture mode: sets cancelAtPeriodEnd", async () => {
    m.getSubscription.mockResolvedValue(pro);
    const res = await cancel();
    expect(res.status).toBe(200);
    expect(m.update).toHaveBeenCalledWith({ where: { ownerId: "user_1" }, data: { cancelAtPeriodEnd: true } });
  });

  it("order mode: 409 CONFLICT even while Pro, nothing written", async () => {
    orderMode();
    m.getSubscription.mockResolvedValue(pro);
    const res = await cancel();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONFLICT", error: expect.stringContaining("Nothing to cancel") });
    expect(m.update).not.toHaveBeenCalled();
    expect(m.subscriptionsCancel).not.toHaveBeenCalled();
  });

  it("is idempotent when already cancelling", async () => {
    m.getSubscription.mockResolvedValue({ ...pro, cancelAtPeriodEnd: true });
    expect((await cancel()).status).toBe(200);
    expect(m.update).not.toHaveBeenCalled();
  });
});
