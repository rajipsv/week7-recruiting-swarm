# W08 billing contracts

Free/Pro tiers via Razorpay, Claude token quota tracked in Prisma. Every module below is built against these
signatures, in parallel. Code against them even if the other module is not written yet. Do not edit a file
owned by another builder; if a contract must change, say so in your report.

Already written (read-only for builders): `prisma/schema.prisma` (billing models at the bottom),
`prisma/migrations/0003_billing/`, `src/lib/plans.ts`, `src/lib/env.ts` (`isRazorpayConfigured`,
`isRazorpayWebhookConfigured`), `src/lib/api-response.ts` (`QUOTA_EXCEEDED: 402`), `.env.example`.
The existing rules in `docs/CONTRACTS.md` still apply (never throw at import time, fixture mode, `withErrors`,
`ok`/`fail`, `logEvent`/`logError`, idempotent status changes).

## Decisions
- Billed party: `ownerId` = Clerk user id = `Job.recruiterId` (`getRecruiterId()`).
- Plans: `PLAN_DEFAULTS` in `src/lib/plans.ts`. FREE 0 paise, 200,000 tokens/month. PRO 99,900 paise/month,
  5,000,000 tokens/month. Read the `Plan` row first, fall back to `PLAN_DEFAULTS`.
- Free exists only in our `Plan` table (Razorpay rejects zero-amount plans). Pro is a Razorpay plan whose id is
  `RAZORPAY_PRO_PLAN_ID`.
- Money: integer paise everywhere (`…Paise` fields). Format only with `formatPaise()`.
- Quota counts Claude `input_tokens + output_tokens` (+ cache creation/read input tokens if present). Voyage is
  recorded with `billedTokens: 0`.
- Periods: PRO with `currentPeriodStart/End` set uses them. Everything else uses the UTC calendar month
  (`[first day 00:00Z, first day of next month 00:00Z)`). `UsagePeriod` is keyed by `periodStart`, so a new
  period starts at 0 with no reset job.
- Effective tier: `PRO` only when `tier = PRO` and status is `ACTIVE`, `AUTHENTICATED` or `PENDING`; otherwise FREE.

## A. Metering + quota (owner: builder-metering)
Files: `src/lib/subscription.ts`, `src/lib/metering.ts`, `src/lib/quota.ts`, edits to `src/lib/extract.ts`,
`src/lib/outreach.ts`, `src/workflows/candidate-pipeline.ts`, `src/app/api/jobs/[id]/resumes/route.ts`,
`src/app/api/applications/[id]/retry/route.ts`, `src/lib/api.ts` (map `QuotaExceededError` in `withErrors`),
`tests/unit/metering.test.ts`, `tests/unit/quota.test.ts`, `tests/unit/subscription.test.ts`.

`src/lib/subscription.ts`
- `export type EffectiveSubscription = { ownerId: string; tier: Tier; status: SubscriptionStatus; planName: string; pricePaise: number; tokenQuota: number; periodStart: Date; periodEnd: Date; cancelAtPeriodEnd: boolean; razorpaySubscriptionId: string | null }`
- `export function calendarMonth(now: Date): { start: Date; end: Date }` (UTC)
- `export function effectiveTier(sub: { tier: PlanTier; status: SubscriptionStatus } | null): Tier`
- `export async function getSubscription(ownerId: string, now = new Date()): Promise<EffectiveSubscription>` — never
  throws for a missing row (treats it as FREE/ACTIVE; does not need to insert).
- `export async function getPlan(tier: Tier): Promise<PlanDefinition & { razorpayPlanId: string | null }>`

`src/lib/metering.ts`
- `export type UsageContext = { ownerId: string; operation: "parse" | "draft" | "embed"; applicationId?: string }`
- `export async function recordUsage(ctx: UsageContext, u: { provider: "anthropic" | "voyage"; model: string; inputTokens: number; outputTokens: number; billedTokens: number }): Promise<void>`
  — one `$transaction`: insert `UsageEvent`, upsert `UsagePeriod` (`tokensUsed: { increment: billedTokens }`) for
  the owner's current `periodStart`. Logs and swallows DB errors (metering must never break the pipeline).
- `export function billedTokensFrom(usage: Anthropic.Usage): number`
- `export async function meteredClaude(ctx: UsageContext | undefined, client: Anthropic, params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>`
  — calls `client.messages.create(params)`, records usage when `ctx` is given, returns the message unchanged.
- `export async function recordFixtureUsage(ctx: UsageContext | undefined, op: "parse" | "draft"): Promise<void>` — fixture mode.

`src/lib/quota.ts`
- `export class QuotaExceededError extends Error { details: QuotaExceededDetails }`
- `export async function getUsage(ownerId: string, now = new Date()): Promise<{ sub: EffectiveSubscription; tokensUsed: number }>`
- `export async function assertQuota(ownerId: string, requestedTokens: number, now = new Date()): Promise<void>`
  — throws `QuotaExceededError` when `tokensUsed + requestedTokens > tokenQuota`.
- `withErrors` turns `QuotaExceededError` into `fail("QUOTA_EXCEEDED", "Monthly token limit reached. Upgrade to Pro to keep going.", { details })`.

Enforcement points
1. `POST /api/jobs/[id]/resumes`: after validation, before storing anything: `assertQuota(recruiterId, files.length * TOKENS_PER_RESUME_ESTIMATE)`.
2. `POST /api/applications/[id]/retry`: `assertQuota(recruiterId, TOKENS_PER_RESUME_ESTIMATE)`.
3. Pipeline: before the Claude call in `parseResume` and in the draft step, `assertQuota(job.recruiterId, 1)`;
   on `QuotaExceededError` set the application `FAILED` with `failureReason: "Monthly token limit reached"` and throw
   `FatalError` (no retry). The existing Retry button resumes it after an upgrade.
4. `extractProfile(bytes, { ..., usage?: UsageContext })` and `draftOutreach({ ..., usage?: UsageContext })` pass
   it to `meteredClaude` (each Claude attempt is recorded). Fixture path calls `recordFixtureUsage`.
   Voyage `embed()` in the pipeline: record with `billedTokens: 0` if the response exposes `usage.total_tokens`;
   otherwise skip. Do not change the `embed()` signature in a breaking way.

## B. Razorpay + webhook (owner: builder-razorpay)
Files: `src/lib/razorpay.ts`, `src/lib/razorpay-events.ts`, `src/app/api/billing/route.ts`,
`src/app/api/billing/subscribe/route.ts`, `src/app/api/billing/verify/route.ts`, `src/app/api/billing/cancel/route.ts`,
`src/app/api/razorpay/webhook/route.ts`, `scripts/razorpay-setup.ts`, `package.json` (script
`"razorpay:setup": "dotenv -e .env.local -- tsx scripts/razorpay-setup.ts"` only), `src/proxy.ts` (protect
`/api/billing(.*)`; the webhook stays public), `fixtures/razorpay/*.json`, `tests/unit/razorpay-*.test.ts`.

`src/lib/razorpay.ts` (package `razorpay@2.9.8` is installed)
- `export function getRazorpay(): Razorpay | null` — null unless `isRazorpayConfigured()`.
- `export function verifyWebhookSignature(rawBody: string, signature: string | null, secret: string): boolean` — HMAC-SHA256 hex, `timingSafeEqual`, false on any malformed input.
- `export function verifyCheckoutSignature(i: { paymentId: string; subscriptionId: string; signature: string }, keySecret: string): boolean` — HMAC of `${paymentId}|${subscriptionId}`.

`src/lib/razorpay-events.ts` (pure, no I/O)
- `export type SubscriptionState = { tier: PlanTier; status: SubscriptionStatus; currentPeriodStart: Date | null; currentPeriodEnd: Date | null; cancelAtPeriodEnd: boolean; lastEventAt: Date | null }`
- `export function applyRazorpayEvent(prev: SubscriptionState, event: { event: string; created_at: number; payload: any }): { next: SubscriptionState; changed: boolean; payment?: { id: string; amountPaise: number; currency: string; status: string } }`
  — events older than `prev.lastEventAt` → `changed: false`. Mapping:
  `subscription.authenticated` → AUTHENTICATED (tier unchanged);
  `subscription.activated` / `.resumed` / `.charged` → ACTIVE + PRO + period from `subscription.entity.current_start/current_end` (unix seconds); `.charged` also returns `payment` (amount already in paise);
  `subscription.pending` → PENDING (keeps PRO); `subscription.halted` → HALTED + FREE; `subscription.paused` → PAUSED + FREE;
  `subscription.cancelled` / `.completed` / `.expired` → that status + FREE, `cancelAtPeriodEnd: false`;
  `payment.failed` → no state change, returns `payment` with status `failed`; unknown → `changed: false`.

Routes (all `withErrors`, `runtime = "nodejs"`, `dynamic = "force-dynamic"`)
- `GET /api/billing` → `BillingSummaryDto` (uses `getUsage` from A; last 10 `Payment` rows).
- `POST /api/billing/subscribe` → `SubscribeResponseDto`. Already Pro (effective) → `CONFLICT`. Creates
  `subscriptions.create({ plan_id, total_count: 12, customer_notify: 1, notes: { ownerId } })`, upserts
  `Subscription { status: CREATED, razorpaySubscriptionId }` (tier stays FREE until the webhook). Not configured →
  `NOT_CONFIGURED`; fixture mode → fake `sub_fixture_…` id.
- `POST /api/billing/verify` `{ razorpay_payment_id, razorpay_subscription_id, razorpay_signature }` → `{ verified: true }`
  or `INVALID_SIGNATURE`. Does NOT change tier (the webhook is the source of truth).
- `POST /api/billing/cancel` → `subscriptions.cancel(id, true)` (end of cycle), sets `cancelAtPeriodEnd: true`.
- `POST /api/razorpay/webhook`: raw `req.text()`, verify `x-razorpay-signature` with `RAZORPAY_WEBHOOK_SECRET`
  (401 `INVALID_SIGNATURE`), dedupe with `WebhookEvent.create({ id: x-razorpay-event-id })` (unique violation →
  `200 { duplicate: true }`), find the Subscription by `payload.subscription.entity.id` or
  `notes.ownerId` (unknown → 200 ignored, logged), apply `applyRazorpayEvent`, write state + `Payment` (upsert by id)
  in one transaction. Always 200 for verified events so Razorpay stops retrying; 5xx only for DB failures.

`scripts/razorpay-setup.ts`: idempotent — list plans, reuse one with `notes.app === "recruiting-swarm"` and
`item.amount === 99900`, else create `{ period: "monthly", interval: 1, item: { name: "Pro", amount: 99900, currency: "INR" }, notes: { app: "recruiting-swarm" } }`;
upsert `Plan` PRO with that `razorpayPlanId` when `DATABASE_URL` is set; print the id. Never print secrets.

## C. Billing UI (owner: builder-ui)
Files: `src/app/dashboard/billing/page.tsx`, `src/components/BillingPanel.tsx`, `src/components/UsageMeter.tsx`,
`src/components/UsageChip.tsx`, edits to `src/app/dashboard/layout.tsx` (nav link + chip),
`src/components/UploadDropzone.tsx` (402 handling), `src/components/ApplicationCard.tsx` / `CandidateDrawer.tsx`
only if needed to show `failureReason` "Monthly token limit reached" with a link to Billing.
- Data: `useSWR("/api/billing", fetcher)` → `BillingSummaryDto`. Subscribe: `send("/api/billing/subscribe", …)` →
  `SubscribeResponseDto`, then load `https://checkout.razorpay.com/v1/checkout.js` once and open
  `new Razorpay({ key, subscription_id, name: "Recruiting Swarm", description: "Pro plan", handler })`; the handler
  POSTs to `/api/billing/verify`, then shows "Payment received — activating Pro…" and revalidates `/api/billing`
  every 3 s for up to 30 s (the webhook flips the tier). Cancel: confirm in an in-page dialog (no `window.confirm`).
- `ApiError` with `code === "QUOTA_EXCEEDED"`: show used/quota and an "Upgrade to Pro" link to `/dashboard/billing`.
- Meter warns at `USAGE_WARN_FRACTION`, errors at 100%. Prices via `formatPaise`. Match the existing Tailwind
  look; WCAG AA, keyboard and focus states, light/dark, works at 360 px, no layout shift (reserve space while loading).

## D. Seed + docs + E2E (owner: builder-seed)
Files: `prisma/seed.ts`, `README.md` (Billing section + env table rows), `docs/BILLING.md` (setup and test runbook),
`tests/e2e/quota.spec.ts`, `fixtures/` additions other than `fixtures/razorpay/`.
- Seed stays idempotent and keeps the existing job seeding. Adds: `Plan` FREE and PRO (from `PLAN_DEFAULTS`;
  PRO `razorpayPlanId` from `RAZORPAY_PRO_PLAN_ID` or null); recruiters `user_e2e_recruiter` (FREE, 20,000 used),
  `user_seed_free_limit` (FREE, 199,000 used), `user_seed_pro` (PRO ACTIVE, `sub_seed_pro`, current period
  around now, 1,200,000 used, two `Payment` rows of 99,900 paise `captured`). `UsageEvent` rows whose
  `billedTokens` sum equals each `UsagePeriod.tokensUsed`. Use deterministic ids so re-runs upsert. Prints a summary.
- Write `UsagePeriod.periodStart` with the same rules as `calendarMonth()` / the PRO period.
