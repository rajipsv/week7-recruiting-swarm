import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRazorpay, verifyCheckoutSignature, verifyWebhookSignature } from "@/lib/razorpay";

const SECRET = "whsec_test_123";
const hmac = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");
const BODY = JSON.stringify({ event: "subscription.activated", created_at: 1797120300 });

describe("verifyWebhookSignature", () => {
  it("accepts a valid signature", () => {
    expect(verifyWebhookSignature(BODY, hmac(SECRET, BODY), SECRET)).toBe(true);
  });

  it("accepts an upper-case hex signature", () => {
    expect(verifyWebhookSignature(BODY, hmac(SECRET, BODY).toUpperCase(), SECRET)).toBe(true);
  });

  it("rejects a tampered body", () => {
    expect(verifyWebhookSignature(BODY + " ", hmac(SECRET, BODY), SECRET)).toBe(false);
    expect(verifyWebhookSignature(BODY.replace("activated", "cancelled"), hmac(SECRET, BODY), SECRET)).toBe(false);
  });

  it("rejects a signature made with the wrong secret", () => {
    expect(verifyWebhookSignature(BODY, hmac("other", BODY), SECRET)).toBe(false);
  });

  it.each([
    ["null", null],
    ["empty", ""],
    ["odd length", hmac(SECRET, BODY).slice(1)],
    ["non-hex", "zz".repeat(32)],
    ["too short", hmac(SECRET, BODY).slice(0, 32)],
    ["too long", hmac(SECRET, BODY) + "00"],
  ])("rejects a %s signature", (_label, sig) => {
    expect(verifyWebhookSignature(BODY, sig as string | null, SECRET)).toBe(false);
  });

  it("rejects when the secret is empty", () => {
    expect(verifyWebhookSignature(BODY, hmac("", BODY), "")).toBe(false);
  });
});

describe("verifyCheckoutSignature", () => {
  const KEY = "key_secret_test";
  const i = { paymentId: "pay_test_1", subscriptionId: "sub_test_1" };
  const good = hmac(KEY, `${i.paymentId}|${i.subscriptionId}`);

  it("accepts HMAC of paymentId|subscriptionId", () => {
    expect(verifyCheckoutSignature({ ...i, signature: good }, KEY)).toBe(true);
  });
  it("rejects swapped ids, wrong key and garbage", () => {
    expect(verifyCheckoutSignature({ paymentId: i.subscriptionId, subscriptionId: i.paymentId, signature: good }, KEY)).toBe(false);
    expect(verifyCheckoutSignature({ ...i, signature: good }, "nope")).toBe(false);
    expect(verifyCheckoutSignature({ ...i, signature: "abc" }, KEY)).toBe(false);
    expect(verifyCheckoutSignature({ ...i, signature: good }, "")).toBe(false);
    expect(verifyCheckoutSignature({ ...i, paymentId: "", signature: good }, KEY)).toBe(false);
  });
});

describe("getRazorpay", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns null when not configured", () => {
    vi.stubEnv("RAZORPAY_KEY_ID", "");
    expect(getRazorpay()).toBeNull();
  });

  it("returns null in fixture mode even with keys", () => {
    vi.stubEnv("FIXTURE_MODE", "1");
    vi.stubEnv("RAZORPAY_KEY_ID", "rzp_test_x");
    vi.stubEnv("RAZORPAY_KEY_SECRET", "s");
    vi.stubEnv("RAZORPAY_PRO_PLAN_ID", "plan_x");
    expect(getRazorpay()).toBeNull();
  });

  it("returns a client when configured", () => {
    vi.stubEnv("FIXTURE_MODE", "0");
    vi.stubEnv("RAZORPAY_KEY_ID", "rzp_test_x");
    vi.stubEnv("RAZORPAY_KEY_SECRET", "s");
    vi.stubEnv("RAZORPAY_PRO_PLAN_ID", "plan_x");
    const c = getRazorpay();
    expect(c).not.toBeNull();
    expect(typeof c?.subscriptions.create).toBe("function");
  });
});
