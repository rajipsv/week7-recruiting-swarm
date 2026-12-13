import { createHmac, timingSafeEqual } from "node:crypto";
import Razorpay from "razorpay";
import { isRazorpayConfigured } from "@/lib/env";

/** Public key id sent to checkout.js when FIXTURE_MODE=1 (no real Razorpay account). */
export const FIXTURE_KEY_ID = "rzp_test_fixture";
/** Checkout signature secret used in fixture mode when RAZORPAY_KEY_SECRET is unset. */
export const FIXTURE_KEY_SECRET = "fixture_key_secret";

let client: Razorpay | null = null;

/** Server-side Razorpay client, or null unless isRazorpayConfigured(). Created lazily, never at import time. */
export function getRazorpay(): Razorpay | null {
  if (!isRazorpayConfigured()) return null;
  client ??= new Razorpay({
    key_id: (process.env.RAZORPAY_KEY_ID ?? "").trim(),
    key_secret: (process.env.RAZORPAY_KEY_SECRET ?? "").trim(),
  });
  return client;
}

const HEX = /^[0-9a-f]+$/i;

/** Constant-time comparison of a hex HMAC against the expected hex digest. False on any malformed input. */
function safeEqualHex(expectedHex: string, given: string | null | undefined): boolean {
  if (typeof given !== "string") return false;
  const sig = given.trim();
  if (sig.length === 0 || sig.length % 2 !== 0 || !HEX.test(sig)) return false;
  const a = Buffer.from(expectedHex, "hex");
  const b = Buffer.from(sig, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const hmacHex = (secret: string, data: string) => createHmac("sha256", secret).update(data, "utf8").digest("hex");

/** `x-razorpay-signature` = hex HMAC-SHA256 of the raw request body with the webhook secret. */
export function verifyWebhookSignature(rawBody: string, signature: string | null, secret: string): boolean {
  try {
    if (typeof rawBody !== "string" || !secret) return false;
    return safeEqualHex(hmacHex(secret, rawBody), signature);
  } catch {
    return false;
  }
}

/** Checkout handler signature for subscriptions = hex HMAC-SHA256 of `${paymentId}|${subscriptionId}` with the key secret. */
export function verifyCheckoutSignature(
  i: { paymentId: string; subscriptionId: string; signature: string },
  keySecret: string,
): boolean {
  try {
    if (!i?.paymentId || !i.subscriptionId || !keySecret) return false;
    return safeEqualHex(hmacHex(keySecret, `${i.paymentId}|${i.subscriptionId}`), i.signature);
  } catch {
    return false;
  }
}

/** Checkout handler signature for orders = hex HMAC-SHA256 of `${orderId}|${paymentId}` with the key secret. */
export function verifyOrderSignature(
  i: { orderId: string; paymentId: string; signature: string },
  keySecret: string,
): boolean {
  try {
    if (!i?.orderId || !i.paymentId || !keySecret) return false;
    return safeEqualHex(hmacHex(keySecret, `${i.orderId}|${i.paymentId}`), i.signature);
  } catch {
    return false;
  }
}

/** Extracts a loggable description from a Razorpay SDK error (it rejects with plain objects, not Errors). Never includes secrets. */
export function describeRazorpayError(err: unknown): { statusCode?: string | number; code?: string; description: string } {
  if (err && typeof err === "object" && "error" in err) {
    const e = err as { statusCode?: string | number; error?: { code?: string; description?: string } };
    return { statusCode: e.statusCode, code: e.error?.code, description: e.error?.description ?? "razorpay error" };
  }
  return { description: err instanceof Error ? err.message : String(err) };
}
