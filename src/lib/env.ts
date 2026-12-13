/**
 * Configuration guards. Every external client checks one of these and degrades
 * gracefully instead of throwing at import time.
 */
const has = (...keys: string[]) => keys.every((k) => (process.env[k] ?? "").trim().length > 0);

/** FIXTURE_MODE=1 forces every external client to return deterministic canned data. */
export const isFixtureMode = () => process.env.FIXTURE_MODE === "1";

export const isDatabaseConfigured = () => has("DATABASE_URL");
export const isClerkConfigured = () =>
  process.env.E2E_BYPASS_CLERK !== "1" && has("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY");
export const isAnthropicConfigured = () => !isFixtureMode() && has("ANTHROPIC_API_KEY");
export const isVoyageConfigured = () => !isFixtureMode() && has("VOYAGE_API_KEY");
export const isSendgridConfigured = () => !isFixtureMode() && has("SENDGRID_API_KEY", "SENDGRID_FROM");
/** Live mode without SendGrid: nothing can reach a candidate, so sends must fail visibly. */
export const isEmailSetupMissing = () => !isFixtureMode() && !isSendgridConfigured();
export const isSendgridWebhookConfigured = () => has("SENDGRID_WEBHOOK_PUBLIC_KEY");
/**
 * Blob auth: a read-write token, or (stores connected to the project on Vercel) OIDC, where the SDK
 * pairs the function's OIDC token with BLOB_STORE_ID on its own.
 */
export const isBlobConfigured = () => has("BLOB_READ_WRITE_TOKEN") || has("BLOB_STORE_ID");
/**
 * Razorpay server API keys. Fixture mode fakes it. The Pro plan id is optional: without it Pro is sold as
 * one-time orders (see billingMode()).
 */
export const isRazorpayConfigured = () => !isFixtureMode() && has("RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET");
/**
 * How Pro is sold: "subscription" (Razorpay Subscriptions, auto-renew) when RAZORPAY_PRO_PLAN_ID is set,
 * otherwise "order" (one-time Razorpay Order per PRO_ORDER_DAYS, for accounts without the Subscriptions product).
 */
export const billingMode = (): "subscription" | "order" => (has("RAZORPAY_PRO_PLAN_ID") ? "subscription" : "order");
/** Razorpay webhook signature secret (set in Dashboard → Webhooks). Not affected by fixture mode. */
export const isRazorpayWebhookConfigured = () => has("RAZORPAY_WEBHOOK_SECRET");
/** Google Calendar goes through the recruiter's Clerk Google OAuth token. */
export const isCalendarConfigured = () => !isFixtureMode() && isClerkConfigured();

/**
 * Public base URL used in candidate emails (booking links). APP_URL wins; on Vercel it falls back to
 * the production domain for production deploys and the deployment's own URL for previews.
 */
export const appUrl = () => {
  const explicit = (process.env.APP_URL ?? "").trim();
  if (explicit) return explicit.replace(/\/$/, "");
  const host =
    process.env.VERCEL_ENV === "production"
      ? process.env.VERCEL_PROJECT_PRODUCTION_URL
      : (process.env.VERCEL_BRANCH_URL ?? process.env.VERCEL_URL);
  return host ? `https://${host}` : "http://localhost:3000";
};

/** Clerk user id used for every request when E2E_BYPASS_CLERK=1. */
export const E2E_RECRUITER_ID = "user_e2e_recruiter";
