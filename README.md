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

Recruiters pay for the Claude tokens the pipeline spends on them. Payments go through Razorpay subscriptions; usage and quota live in Postgres.

| Plan | Price | Claude tokens per month |
|---|---|---|
| Free | ₹0 | 200,000 (about 16 resumes) |
| Pro | ₹999 / month | 5,000,000 (about 400 resumes) |

- Every Claude call (resume parse, outreach draft) records a `UsageEvent` and adds its input + output tokens to the recruiter's `UsagePeriod`. Voyage embeddings are recorded with 0 billed tokens.
- Before work starts, an upload reserves an estimate of 12,000 tokens per resume. If that would go over the quota, the API returns `402 QUOTA_EXCEEDED` and the dashboard shows an **Upgrade to Pro** link. The pipeline also checks before each Claude call; an application stopped there shows "Monthly token limit reached" and can be retried after upgrading.
- Free periods are UTC calendar months. Pro periods follow the Razorpay billing cycle. A new period starts at 0; there is no reset job.
- Free is only a row in our `Plan` table, because Razorpay does not allow zero-amount plans. Pro is a Razorpay plan created with `npm run razorpay:setup`.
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
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | for billing | Razorpay API keys (test mode keys start with `rzp_test_`). Without them, Upgrade is disabled with an explanation |
| `RAZORPAY_PRO_PLAN_ID` | for billing | the Pro plan id printed by `npm run razorpay:setup` |
| `RAZORPAY_WEBHOOK_SECRET` | for billing | the secret you type when creating the webhook in the Razorpay Dashboard; unsigned or wrongly signed webhooks get 401 |
| `NEXT_PUBLIC_RAZORPAY_KEY_ID` | for billing | same value as `RAZORPAY_KEY_ID` (public; used by checkout) |

Google Calendar needs custom Google OAuth credentials on the Clerk Google connection, with the `calendar.events` and `calendar.freebusy` scopes. Clerk's shared development credentials cannot return Google tokens, so without custom credentials an approved application fails before the invite is sent. Recruiters who linked Google before the switch must connect it again. Set `FIXTURE_MODE=1` to demo scheduling without Google (this also turns Anthropic, Voyage and SendGrid into fixtures).
