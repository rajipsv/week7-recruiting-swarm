# Recruiting Swarm (P4)

An agentic hiring pipeline: **resume → structured profile → fit score against a JD → personalised outreach → booked interview**. A recruiter approves every email in a Next.js dashboard before it is sent, and the dashboard measures booking and show-up rates.

- [problem-statement.md](problem-statement.md): the W07 brief.
- [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md): architecture, data model, build phases.
- [docs/CONTRACTS.md](docs/CONTRACTS.md): module signatures and behaviour rules.
- [docs/BILLING.md](docs/BILLING.md): Free/Pro billing setup and test runbook; [docs/BILLING_CONTRACTS.md](docs/BILLING_CONTRACTS.md): billing module contracts.

## Architecture

```mermaid
flowchart LR
  R[Recruiter dashboard<br/>Next 16 + Clerk] -- upload PDFs --> U[/api/jobs/:id/resumes/]
  U --> B[(Vercel Blob<br/>private)]
  U -- start --> W

  subgraph W[candidatePipeline · Vercel Workflow]
    direction TB
    P[1 parse<br/>Claude reads PDF] --> E[2 embed<br/>Voyage voyage-3.5]
    E --> S[3 score<br/>pgvector cosine + skills]
    S --> D[4 draft<br/>Claude outreach]
    D --> H{{5 approval hook}}
    H -- approve --> O[6 propose slots<br/>Google freebusy + SendGrid]
    O --> K{{7 booking hook<br/>vs sleep 5d → follow-up → expire}}
    K -- slot picked --> I[8 book<br/>Calendar event + Meet]
    I --> M[9 reminders<br/>T-24h, T-1h]
  end

  R -- Approve / Edit / Reject --> H
  C[Candidate<br/>/book/:token] -- pick slot --> K
  W <--> DB[(Neon Postgres<br/>pgvector + HNSW)]
```

Every step re-reads its row and short-circuits when the application is already past that stage, so replays are idempotent. Every external client has an `isXConfigured()` guard and a deterministic fixture mode (`FIXTURE_MODE=1`), so the pipeline runs end to end without any API keys.

| Concern | Choice |
|---|---|
| Resume parsing | Claude (`claude-sonnet-5-5`) reads the PDF as a document block and returns a zod-validated `CandidateProfile` via a tool call. Open a candidate and choose **Parser reasoning** to see each step, with Claude's reasoning summary, as a swimlane |
| Embeddings | Voyage AI `voyage-3.5`, 1024 dims, stored in pgvector with HNSW cosine indexes |
| Fit score | `0.7 × semantic (cosine rescaled 0.2–0.9 → 0–100) + 0.3 × required-skill coverage` |
| Orchestration | Vercel Workflow: durable steps, hooks for approval and booking, durable sleeps for reminders |
| Email | SendGrid, with a signed event webhook for delivered / open tracking |
| Calendar | Google Calendar through the recruiter's Clerk Google OAuth token |

## Local setup

```bash
npm install
cp .env.example .env.local        # then fill in, or pull: vercel env pull .env.local
npm run db:deploy                 # applies migrations (pgvector + HNSW)
npm run db:seed                   # 2 sample jobs, Free/Pro plans, 3 demo recruiters with usage
npm run dev
```

Useful flags in `.env.local`:
- `FIXTURE_MODE=1`: Anthropic, Voyage, SendGrid and Google return canned data.
- `E2E_BYPASS_CLERK=1` and `NEXT_PUBLIC_E2E_BYPASS=1`: skip sign-in and use a fixed recruiter id.
- `WORKFLOW_SLEEP_OVERRIDE=1m`: shorten every durable sleep to test follow-ups and reminders.

Regenerate the synthetic resume PDFs with `npm run fixtures:pdf`. The people in `fixtures/` are fictional.

## Billing (Free/Pro)

Recruiters pay for the Claude tokens the pipeline spends on them. Payments go through Razorpay; usage and quota live in Postgres.

| Plan | Price | Claude tokens per month |
|---|---|---|
| Free | ₹0 | 200,000 (about 16 resumes) |
| Pro | ₹999 for 30 days (order mode) or ₹999 / month (subscription mode) | 5,000,000 (about 400 resumes) |

Pro is sold in one of two modes. The app picks the mode from one variable:

| Mode | When | How Pro works | Env vars |
|---|---|---|---|
| **Order** (default) | `RAZORPAY_PRO_PLAN_ID` is empty | One-time Razorpay Order. Each ₹999 payment adds 30 days of Pro. No auto-renew: Pro ends on its own and the recruiter goes back to Free. Paying again while Pro adds 30 days to the current end date. Works on accounts without the Razorpay Subscriptions product. | `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` |
| **Subscription** | `RAZORPAY_PRO_PLAN_ID` is set | Razorpay Subscriptions, renews monthly, can be cancelled from the billing page. Needs the Subscriptions product on the Razorpay account. | the three above, plus `RAZORPAY_PRO_PLAN_ID` |

Webhook URL for both modes: `https://week7-recruiting-swarm.vercel.app/api/razorpay/webhook`. Events to tick: in order mode `order.paid` and `payment.failed`; in subscription mode the `subscription.*` events listed in [docs/BILLING.md](docs/BILLING.md) and `payment.failed`.

- Every Claude call (resume parse, outreach draft) records a `UsageEvent` and adds its input + output tokens to the recruiter's `UsagePeriod`. Voyage embeddings are recorded with 0 billed tokens.
- Before work starts, an upload reserves an estimate of 12,000 tokens per resume. If that would go over the quota, the API returns `402 QUOTA_EXCEEDED` and the dashboard shows an **Upgrade to Pro** link. The pipeline also checks before each Claude call; an application stopped there shows "Monthly token limit reached" and can be retried after upgrading.
- Free periods are UTC calendar months. Pro periods run from payment to the paid end date (order mode) or follow the Razorpay billing cycle (subscription mode). A new period starts at 0; there is no reset job.
- Free is only a row in our `Plan` table, because Razorpay does not allow zero-amount plans. In subscription mode Pro is also a Razorpay plan, created with `npm run razorpay:setup`; order mode needs no Razorpay plan.
- The Razorpay webhook (`/api/razorpay/webhook`) is the source of truth for the tier: checkout alone does not make anyone Pro.

Setup, webhook configuration, seeded demo users and how to test each step: [docs/BILLING.md](docs/BILLING.md). Module contracts: [docs/BILLING_CONTRACTS.md](docs/BILLING_CONTRACTS.md).

## Tests

```bash
npm test               # Vitest unit tests (run from a C:/ path on Windows, not c:/)
npm run test:e2e       # Playwright: upload → approve → book, reject, and the Free quota block (needs DATABASE_URL)
```

## Deploy (Vercel)

The project is linked as `recruiting-swarm`. The `vercel-build` script runs `prisma generate && prisma migrate deploy && next build`, so migrations apply on every deploy.

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Postgres with pgvector (set by the Vercel Prisma Postgres or Neon integration) |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | yes | Clerk app "Recruiting Swarm" |
| `BLOB_STORE_ID` (or `BLOB_READ_WRITE_TOKEN`) | yes | Set when the Blob store `recruiting-swarm-resumes` is connected; auth is OIDC on Vercel. Locally, without either, resumes go to `.uploads/` |
| `ANTHROPIC_API_KEY`, `VOYAGE_API_KEY` | for real parsing/scoring | fixture behaviour without them |
| `SENDGRID_API_KEY`, `SENDGRID_FROM`, `SENDGRID_WEBHOOK_PUBLIC_KEY` | key and sender for real email; webhook key for delivery tracking | without the key and a verified sender, approved applications fail with "Email is not set up". `FIXTURE_MODE=1` logs emails instead |
| `APP_URL` | no | defaults to the Vercel production / preview URL |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | for billing (both modes) | Razorpay API keys (test mode keys start with `rzp_test_`). Without them, the buy button is disabled with an explanation. The key id reaches the browser through the checkout response, so there is no `NEXT_PUBLIC_` copy |
| `RAZORPAY_WEBHOOK_SECRET` | for billing (both modes) | the secret you type when creating the webhook in the Razorpay Dashboard; unsigned or wrongly signed webhooks get 401 |
| `RAZORPAY_PRO_PLAN_ID` | subscription mode only | the Pro plan id printed by `npm run razorpay:setup`. Leave it unset for order mode (one-time 30-day payments) |

If you add the Razorpay variables as Vercel **Sensitive** ("Secret") variables, `vercel env pull` cannot download them and Vercel does not allow them in the Development environment. Put them in `.env.local` by hand for local work.

Google Calendar needs custom Google OAuth credentials on the Clerk Google connection, with the `calendar.events` and `calendar.freebusy` scopes. Clerk's shared development credentials cannot return Google tokens, so without custom credentials an approved application fails before the invite is sent. Recruiters who linked Google before the switch must connect it again. Set `FIXTURE_MODE=1` to demo scheduling without Google (this also turns Anthropic, Voyage and SendGrid into fixtures).
