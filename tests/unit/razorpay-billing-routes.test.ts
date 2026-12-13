import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  getRecruiterId: vi.fn(),
  getSubscription: vi.fn(),
  upsert: vi.fn(),
  update: vi.fn(),
  findUnique: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getRecruiterId: m.getRecruiterId }));
vi.mock("@/lib/subscription", () => ({ getSubscription: m.getSubscription }));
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
  vi.stubEnv("RAZORPAY_PRO_PLAN_ID", "");
  vi.stubEnv("FIXTURE_MODE", "1");
  m.getRecruiterId.mockResolvedValue("user_1");
  m.getSubscription.mockResolvedValue(free);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/billing/subscribe", () => {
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
    expect(body.data.subscriptionId).toMatch(/^sub_fixture_/);
    expect(body.data.keyId).toBe(FIXTURE_KEY_ID);
    const u = m.upsert.mock.calls[0][0];
    expect(u.create).toMatchObject({ ownerId: "user_1", tier: "FREE", status: "CREATED", razorpaySubscriptionId: body.data.subscriptionId });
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

  it("is idempotent when already cancelling", async () => {
    m.getSubscription.mockResolvedValue({ ...pro, cancelAtPeriodEnd: true });
    expect((await cancel()).status).toBe(200);
    expect(m.update).not.toHaveBeenCalled();
  });
});
