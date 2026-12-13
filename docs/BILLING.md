# Billing runbook (Free/Pro, Razorpay)

How to set up Razorpay, connect the webhook, seed demo data and check that billing works. The module contracts
are in [BILLING_CONTRACTS.md](BILLING_CONTRACTS.md).

## How it works

| Plan | Price | Claude tokens per month | Where it lives |
|---|---|---|---|
| Free | ₹0 | 200,000 | `Plan` row only |
| Pro | ₹999 / month (99,900 paise) | 5,000,000 | `Plan` row + Razorpay plan `RAZORPAY_PRO_PLAN_ID` |

- The billed party is the recruiter (Clerk user id, the same as `Job.recruiterId`).
- Each Claude call records a `UsageEvent` (input + output tokens, plus cache tokens if any) and adds the
  total to the recruiter's `UsagePeriod.tokensUsed`. Voyage embeddings are recorded with `billedTokens: 0`.
- Upload and Retry reserve an estimate of 12,000 tokens per resume before any work starts. If
  `tokensUsed + estimate > quota`, the API returns `402 QUOTA_EXCEEDED`, nothing is stored, and the dashboard
  shows used/quota with an **Upgrade to Pro** link to `/dashboard/billing`.
- The pipeline checks again before each Claude call. If the limit is hit mid-run, the application goes to
  `FAILED` with "Monthly token limit reached". After upgrading, the Retry button resumes it.
- Periods: Free uses the UTC calendar month (`[1st 00:00Z, next 1st 00:00Z)`). Pro uses Razorpay's
  `current_start`/`current_end`. Usage rows are keyed by period start, so a new period starts at 0 without any
  reset job.
- A recruiter counts as Pro only when `tier = PRO` and status is `ACTIVE`, `AUTHENTICATED` or `PENDING`.
- The webhook decides the tier. Checkout plus `/api/billing/verify` only confirms the payment signature; the
  tier flips to Pro when `subscription.activated` or `subscription.charged` arrives.

### Why Free is not a Razorpay plan

Razorpay does not allow plans with a zero amount. Free therefore exists only in our `Plan` table, and every
recruiter without an effective Pro subscription is on Free. Only Pro is a Razorpay plan. This also means a Free
user never goes through checkout and never has a Razorpay customer or subscription.

## 1. Razorpay test-mode setup

1. Sign in to the Razorpay Dashboard and switch to **Test Mode** (toggle at the top).
2. Go to **Account & Settings → API Keys** and generate a test key. Put it in `.env.local`:
   ```
   RAZORPAY_KEY_ID=rzp_test_...
   RAZORPAY_KEY_SECRET=...
   NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_test_...   # same value as RAZORPAY_KEY_ID
   ```
3. Create the Pro plan:
   ```bash
   npm run razorpay:setup
   ```
   The script is idempotent. It reuses an existing plan tagged `notes.app = "recruiting-swarm"` with amount
   99,900 paise, or creates one (monthly, ₹999, INR). It prints the plan id and, when `DATABASE_URL` is set,
   saves it on the `Plan` PRO row.
4. Put the printed id in `.env.local` as `RAZORPAY_PRO_PLAN_ID=plan_...`.
5. On Vercel, add the same five variables to the Production environment (and Preview if you test there), then
   redeploy.

Without `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_PRO_PLAN_ID`, the billing page still shows usage
but the Upgrade button is disabled with an explanation. With `FIXTURE_MODE=1`, subscribe returns a fake
`sub_fixture_…` id and no Razorpay call is made.

Never paste keys or the webhook secret into code, issues or logs. `.env.example` keeps empty placeholders only.

## 2. Webhook setup

1. In the Razorpay Dashboard (Test Mode), go to **Account & Settings → Webhooks → Add New Webhook**.
2. Webhook URL: `https://<production-domain>/api/razorpay/webhook`
3. Secret: type a long random string. Save the same value as `RAZORPAY_WEBHOOK_SECRET` in Vercel (and in
   `.env.local` if you test locally through a tunnel).
4. Tick these events:
   - `subscription.authenticated`
   - `subscription.activated`
   - `subscription.charged`
   - `subscription.pending`
   - `subscription.halted`
   - `subscription.cancelled`
   - `subscription.completed`
   - `subscription.paused`
   - `subscription.resumed`
   - `payment.failed`
5. Save. Use the production domain, not a preview URL: **Vercel Deployment Protection blocks webhooks to
   preview deployments** (Razorpay gets the Vercel login page instead of the app). If you must test on a
   preview, turn on "Protection Bypass for Automation" for that project and add its query parameter to the URL,
   or test locally through a tunnel such as `cloudflared tunnel --url http://localhost:3000`.

What the endpoint does: it reads the raw body, checks `x-razorpay-signature` (HMAC-SHA256 with the secret) and
returns 401 if it does not match. It stores `x-razorpay-event-id` in `WebhookEvent`, so a resent event returns
`200 { duplicate: true }` and changes nothing. Events older than the last one applied are ignored. Unknown
subscriptions are logged and answered with 200. Verified events always get 200, so Razorpay stops retrying;
only a database failure returns 5xx.

| Event | Result |
|---|---|
| `subscription.authenticated` | status `AUTHENTICATED` (tier unchanged) |
| `subscription.activated`, `.charged`, `.resumed` | `ACTIVE`, tier `PRO`, period from Razorpay; `.charged` also stores a `Payment` |
| `subscription.pending` | `PENDING`, stays Pro while Razorpay retries the charge |
| `subscription.halted`, `.paused` | that status, tier `FREE` |
| `subscription.cancelled`, `.completed` | that status, tier `FREE` |
| `payment.failed` | stores a `Payment` with status `failed`, no tier change |

## 3. Seed data

```bash
npm run db:deploy   # apply migrations, including 0003_billing
npm run db:seed
```

The seed is idempotent. Run it again at any time to reset the demo users' current period. It upserts the two
fixture jobs (for `user_e2e_recruiter`, or `SEED_RECRUITER_ID` if set), the `Plan` rows FREE and PRO (PRO's
`razorpayPlanId` comes from `RAZORPAY_PRO_PLAN_ID`, else null), and these three recruiters:

| Owner | Plan | Used / quota | Period | What it shows |
|---|---|---|---|---|
| `user_e2e_recruiter` | Free, ACTIVE | 20,000 / 200,000 | this UTC month | normal Free use; this is the user you are signed in as with `E2E_BYPASS_CLERK=1` |
| `user_seed_free_limit` | Free, ACTIVE | 199,000 / 200,000 | this UTC month | the next resume upload (estimate 12,000) is blocked with 402 |
| `user_seed_pro` | Pro, ACTIVE, `sub_seed_pro` | 1,200,000 / 5,000,000 | started 10 days ago, ends in 20 days | Pro usage and billing history: two captured ₹999 payments (`pay_seed_pro_1`, `pay_seed_pro_2`) |

Each user's `UsageEvent` rows (ids `seed_ue_<owner>_<n>`: parse, draft and one Voyage embed with 0 billed
tokens) add up exactly to its `UsagePeriod.tokensUsed`. Re-running deletes and recreates these rows, plus any
events in the current period for these three demo users, inside one transaction, so totals never drift.

The seed prints a table of owner, tier, used/quota and period. It never prints environment values.

The E2E bypass always signs in as `user_e2e_recruiter`. The other two users are there for SQL checks and for
the quota and billing-history examples below; the app shows them only to a Clerk user with that id.

## 4. Checking each W08 success criterion

The W08 brief is not in this repo. The checks below cover the behaviour in BILLING_CONTRACTS.md.

### Free users get a monthly token quota, and usage is metered
1. `npm run db:seed`, then `npm run dev` with `E2E_BYPASS_CLERK=1`, `NEXT_PUBLIC_E2E_BYPASS=1`,
   `FIXTURE_MODE=1`.
2. Open `/dashboard/billing`: Free, 20,000 / 200,000 tokens, resets on the 1st of next month (UTC).
3. Upload one resume to a seeded job and let it reach DRAFTED. Fixture mode records parse 9,000 + draft 3,000.
4. Reload billing: 32,000 / 200,000. In SQL:
   `select operation, sum("billedTokens") from "UsageEvent" where "ownerId"='user_e2e_recruiter' group by 1;`

### Uploads are blocked at the limit, with a way to upgrade
1. Automated: `npm run test:e2e -- quota` (see "E2E" below).
2. By hand: set `user_e2e_recruiter`'s current `UsagePeriod.tokensUsed` to 199,000, upload a resume.
   Expected: the message "Monthly token limit reached. Upgrade to Pro to keep going.", used/quota, an
   **Upgrade to Pro** link to `/dashboard/billing`, a 402 `QUOTA_EXCEEDED` response, and no new application.
   Re-seed to restore 20,000.

### A recruiter can upgrade to Pro with Razorpay (test mode)
1. Complete sections 1 and 2, deploy to production, and sign in as a real Clerk user.
2. Billing → **Upgrade to Pro** → Razorpay checkout opens. Pay with a test card or UPI (section 5).
3. The page shows "Payment received — activating Pro…" and polls. Within a few seconds the webhook arrives and
   the page shows Pro, 5,000,000 tokens, and the next renewal date.
4. Razorpay Dashboard → Webhooks → your webhook: deliveries for `subscription.authenticated`,
   `subscription.activated` and `subscription.charged` with response 200.
5. Billing history lists the ₹999 payment with status `captured`.

### The webhook is the source of truth and is safe to replay
1. From the Razorpay Dashboard, resend a delivered event: the response is 200 with `duplicate: true`, nothing
   changes.
2. Send a request with a wrong signature, e.g.
   `curl -i -X POST https://<production-domain>/api/razorpay/webhook -H 'x-razorpay-signature: bad' -d '{}'`:
   the response is 401 `INVALID_SIGNATURE`.
3. Locally you can sign a sample payload from `fixtures/razorpay/` yourself:
   ```bash
   body=fixtures/razorpay/<event>.json
   sig=$(openssl dgst -sha256 -hmac "$RAZORPAY_WEBHOOK_SECRET" "$body" | sed 's/^.*= //')
   curl -i -X POST http://localhost:3000/api/razorpay/webhook \
     -H "content-type: application/json" -H "x-razorpay-signature: $sig" \
     -H "x-razorpay-event-id: evt_local_$(date +%s)" --data-binary @"$body"
   ```
   (Run it in a shell that already has the secret exported; do not paste the secret on the command line.)

### Pro has the larger quota
1. Sign in as a Pro user (after the upgrade above), or look at `user_seed_pro` in SQL.
2. Billing shows 1,200,000 / 5,000,000 and a period that follows the Razorpay cycle, not the calendar month.
3. Uploads go through while used + 12,000 per resume stays within 5,000,000.

### Cancel, failed renewals and downgrade
1. Billing → **Cancel** → confirm in the dialog. Pro stays until the period ends (`cancelAtPeriodEnd`), and the
   page says when it ends.
2. In the Razorpay Dashboard (Subscriptions), you can cancel immediately, pause or halt a test subscription. The
   matching webhook moves the recruiter to Free; the quota drops to 200,000 for the rest of the period.
3. A failed renewal sends `subscription.pending`: the recruiter stays Pro while Razorpay retries.
   `payment.failed` shows up in billing history with status `failed`.

### Usage resets each period without a job
1. Free: on the 1st (UTC) the app looks up a new `UsagePeriod` row, which starts at 0.
2. Pro: after `subscription.charged` moves `currentPeriodStart` forward, usage starts at 0 for the new cycle.
3. To check without waiting, move `Subscription.currentPeriodStart/End` for a test Pro user forward, or check
   the unit tests (`npm test -- quota subscription`).

## 5. Razorpay test payments

Test mode never moves real money. Razorpay updates its test numbers from time to time; check
<https://razorpay.com/docs/payments/payments/test-card-details/> if one is rejected.

| Method | Details | Result |
|---|---|---|
| Card (Visa) | `4111 1111 1111 1111` | success |
| Card (Mastercard) | `5267 3181 8797 5449` | success |
| UPI | `success@razorpay` | success |
| UPI | `failure@razorpay` | failure |

For cards use any future expiry date, any CVV, and any name. Razorpay then shows a test bank page: choose
**Success** or **Failure**. Subscriptions need a card that supports recurring payments; if checkout says the
card is not supported for subscriptions, pick one marked for recurring/subscriptions on the page linked above.

## E2E

`tests/e2e/quota.spec.ts` checks the block at the limit. It skips without `DATABASE_URL`, like the other specs.

The Clerk bypass always signs in as `user_e2e_recruiter`, so the spec cannot act as `user_seed_free_limit`.
Instead, `beforeAll` sets `user_e2e_recruiter` to Free/ACTIVE with 199,000 tokens used this UTC month, the test
uploads a fixture resume and expects a 402 `QUOTA_EXCEEDED`, the quota message, an Upgrade link to
`/dashboard/billing` and no new application. `afterAll` restores the original `Subscription` and `UsagePeriod`
rows. A second test checks that the seeded `user_seed_free_limit` is over the limit and that its events add up
(skipped if the seed has not been run this month).

Note: every `pipeline.spec.ts` run spends about 36,000 fixture tokens for `user_e2e_recruiter`. Run
`npm run db:seed` before the suite to reset it to 20,000, or the Free quota will eventually block that spec.
