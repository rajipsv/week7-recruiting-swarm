# P4 Recruiting Swarm — Implementation Plan

## Context
W07 portfolio deliverable (`week7-recruiting-swarm/problem-statement.md`): an agentic hiring pipeline for hrms.intelliforge.tech. The pipeline runs **resume → structured profile → fit score against a JD → personalised outreach → booked interview**. A recruiter dashboard holds the human approval gate. The folder is empty apart from the brief, so this is a new build.

Decisions made with the user:
- **Parser:** Claude does the extraction. It reads the PDF as a document block and returns schema-checked output. This replaces spaCy/GLiNER, so everything runs in TypeScript on Vercel.
- **Embeddings:** Voyage AI `voyage-3.5` (1024 dimensions), stored in pgvector.
- **Orchestration:** Vercel Workflow (`"use workflow"` / `"use step"`). It gives durable steps, a hook that pauses the run for recruiter approval, and durable sleep for reminders.
- **Stack:** Next 16 + Clerk 7 + Tailwind 4 + Prisma 6, matching `intelliforge-bootcamp`. The brief says Next 14; we are using Next 16 on purpose.

Conventions carried over from `intelliforge-bootcamp/CLAUDE.md`:
- Every external client has an `isXConfigured()` guard and never throws at import time.
- Side effects are best-effort and logged.
- Status changes are idempotent (short-circuit when the row is already in the target state).
- `.env.local` plus `dotenv-cli` for `db:*` scripts.
- Playwright runs with an `E2E_BYPASS_CLERK` flag.

## Architecture

```
Upload PDF(s) to a Job ──► Vercel Blob ──► start(candidatePipeline, [applicationId])
 candidatePipeline  ("use workflow")
  1. parseResume      step: Claude reads the PDF → CandidateProfile JSON (zod)
  2. embedCandidate   step: Voyage embeds the profile text → candidate.embedding
  3. scoreFit         step: SQL 1 - (c.embedding <=> j.embedding) + skill overlap → fitScore
  4. draftOutreach    step: Claude writes a personalised email from profile + JD + score
  5. await approval   hook (token = applicationId). Dashboard Approve/Edit/Reject resumes it
  6. proposeSlots     step: Google Calendar freebusy → 3 open slots → SendGrid email with /book links
  7. await booking    hook (token = booking token), raced against sleep(5d) → one follow-up, then expire
  8. bookInterview    step: Calendar event + Meet link, candidate added as attendee (Google sends invite)
  9. reminders        sleep until T-24h → SendGrid reminder; sleep until T-1h → second reminder
```
The reminders in step 9, and the attended / no-show tracking, are the levers for the brief's "+40% show-up" claim. The dashboard measures the claim instead of just asserting it.

## Data model (`prisma/schema.prisma`, Neon Postgres + `CREATE EXTENSION vector`)
- `Job`: id, recruiterId (Clerk user), title, description, requiredSkills[], minYears, `embedding Unsupported("vector(1024)")?`, status.
- `Candidate`: id, name, email, phone, location, skills[], yearsExperience, education Json, experience Json, summary, resumeBlobUrl, `embedding vector(1024)?`, parseSource (`claude`), rawExtraction Json.
- `Application`: id, jobId, candidateId, stage enum, fitScore, skillMatch Json, workflowRunId, rejectionReason, timestamps. Unique on (jobId, candidateId).
  - Stage enum: `UPLOADED · PARSED · SCORED · DRAFTED · APPROVED · INVITED · SCHEDULED · ATTENDED · NO_SHOW · REJECTED · EXPIRED · FAILED`.
- `OutreachEmail`: applicationId, kind (`INVITE|FOLLOWUP|REMINDER_24H|REMINDER_1H`), subject, bodyHtml, draftedBy (`claude|recruiter-edited`), status, sendgridMessageId, sentAt.
- `Interview`: applicationId, startsAt, endsAt, googleEventId, meetUrl, bookingToken (unique), status.
- An HNSW index on both embedding columns is created in a raw SQL migration. Vector reads and writes go through `prisma.$queryRaw` / `$executeRaw` in `src/lib/vector.ts`.

## Project layout & key files
- `src/lib/anthropic.ts`: SDK client plus `isAnthropicConfigured()`.
  - Model `claude-sonnet-5-5` for extraction and drafting.
  - Extraction uses a forced tool call whose input_schema is the zod `CandidateProfile`, then re-validates with zod.
  - The PDF goes in as a base64 `document` content block, so no PDF library is needed.
- `src/lib/extract.ts`: `extractProfile(pdfBytes)` returns a `CandidateProfile`. The prompt also normalises skill names (e.g. "JS" → "JavaScript").
- `src/lib/voyage.ts`: `embed(texts, inputType: 'document'|'query')` via fetch to the Voyage API, plus `isVoyageConfigured()`.
  - Candidate profiles and JDs both embed as `document`.
  - The JD embedding is computed when the job is saved.
- `src/lib/vector.ts`: `setEmbedding(table, id, vec)`, `cosineFit(applicationId)`, `rankCandidates(jobId, limit)`.
- `src/lib/scoring.ts`: final score = 0.7 × cosine (rescaled to 0–100) + 0.3 × required-skill coverage. It also returns matched and missing skills, so the dashboard can explain the score.
- `src/lib/outreach.ts`: Claude drafts subject and body.
  - The prompt cites 2–3 specific profile facts and the JD role, contains no invented claims, and stays under 150 words.
  - The booking-link and slot sections are added in code, not by Claude.
- `src/lib/sendgrid.ts`: `@sendgrid/mail`, plus `isSendgridConfigured()`. When it is unconfigured, the email is written to the DB and logged, so local runs still finish.
- `src/lib/calendar.ts`: uses `googleapis`.
  - The recruiter's Google access token comes from Clerk with `clerkClient().users.getUserOauthAccessToken(userId, 'google')`. Calendar scopes are added to the Clerk Google connection, so no token storage of our own is needed.
  - `findOpenSlots(userId, range, durationMin, workingHours)` uses `freebusy.query`.
  - `createInterviewEvent(...)` uses `conferenceData` for Meet and `sendUpdates: 'all'`.
- `src/workflows/candidate-pipeline.ts`: the workflow above. Each step re-reads the DB row and short-circuits if its stage is already past, so a step replay is idempotent.
- `src/app/api/jobs/[id]/resumes/route.ts`: takes a multi-file upload, stores each file in Blob, upserts Candidate and Application, then calls `start()`.
- `src/app/api/applications/[id]/decision/route.ts`: Clerk-auth plus an ownership check. It saves edits to the draft, then resumes the approval hook with `{approve, editedBody?}`.
- `src/app/book/[token]/page.tsx`: public candidate page that lists the offered slots. Picking one resumes the booking hook. Taken slots are re-checked against freebusy before confirming.
- `src/app/api/sendgrid/events/route.ts` (optional): delivered/open events from SendGrid. The request signature is verified.
- `next.config.ts`: wrapped with `withWorkflow()` from `workflow/next`.
- `src/proxy.ts` (Next 16 renamed `middleware.ts` to `proxy.ts`): Clerk protects `/dashboard(.*)` and `/api/(jobs|applications)(.*)`. `/book/*` stays public.

## Dashboard (Next 16 App Router, Clerk-gated)
- `/dashboard`: job list plus metric cards.
  - Pipeline counts per stage.
  - Median time from upload to invite.
  - Booking rate.
  - Show-up rate, from recruiter-marked ATTENDED / NO_SHOW.
- `/dashboard/jobs/new`: JD editor with title, description, required skills and minimum years. Saving embeds the JD.
- `/dashboard/jobs/[id]`: Kanban with columns New/Parsing → Scored → Awaiting approval → Invited → Scheduled → Done/Rejected.
  - Each card shows name, fit score badge, top matched skills and any failure state.
  - The upload dropzone sits in the page header.
  - The board polls every 5 s (SWR) while any run is active.
- Candidate drawer:
  - Parsed profile, resume PDF link, score breakdown (cosine, matched and missing skills).
  - **Email preview**: rendered HTML with an editable textarea and Approve & send / Reject (with reason) buttons.
  - Interview details, plus Mark attended / No-show.
- `/dashboard/settings`: Google Calendar connection status (whether the Clerk Google token has calendar scope), working hours, interview length.

## AI harness (skills)
Project skills in `.claude/skills/`, imported from `~/Downloads/private-skills`:

| Skill | Use it for |
|---|---|
| `clerk-setup`, `clerk-nextjs-patterns` | Phase 1 auth, `proxy.ts` matchers, server-side `auth()`, Google OAuth token access |
| `prisma-expert`, `postgres-best-practices` | Schema, `Unsupported("vector")`, raw SQL migration for pgvector + HNSW, query tuning |
| `harden-webhook-endpoint` | SendGrid event webhook, `/book/[token]` replay and idempotency guards |
| `vitest-playwright-msw` | Unit tests + MSW mocks for Anthropic / Voyage / SendGrid / Google, Playwright E2E. Ignore its DropFlow paths. |
| `systematic-debugging` | Any failing test or failed workflow run |
| `parallel-phase-shipping` | Running the 5 build phases with `builder` subagents and a gate per phase |

Already available as session or plugin skills, so not copied:
- `claude-api`: extraction and drafting calls.
- `vercel:workflow`: load it before writing `candidate-pipeline.ts`.
- `vercel:vercel-storage`: Blob.
- `vercel:deploy` / `vercel:env`.
- `ui-ux-pro-max`: Kanban and drawer UI.
- `dataviz`: metric cards.

## Build phases
1. **Scaffold.** Create the Next 16 app with Clerk 7, Tailwind 4, Prisma and Neon (via Vercel Marketplace). Enable pgvector, write the schema and migrations, add `.env.example`, and port `isXConfigured()` and api-response helpers from bootcamp `src/lib/`.
2. **Parse + score.**
   - Build the extraction, Voyage and vector modules plus the upload route.
   - Add the seed script with 2 JDs and about 6 sample resume PDFs in `fixtures/` (synthetic people, not real ones).
   - Run steps 1–3 as a workflow and verify the ranking looks sensible.
3. **Outreach + approval.** Build the draft step, the approval hook, the decision API, the Kanban and drawer UI, and SendGrid sending.
4. **Calendar + booking.** Wire Google scopes in Clerk, then build slot finding, the `/book/[token]` page, the booking hook with the follow-up timeout, event creation and the reminder sleeps.
5. **Polish + deploy.**
   - Add metrics cards and failure states (a FAILED stage with a retry button that calls `start()` again).
   - Add a README with an architecture diagram.
   - Deploy to Vercel with Blob and Neon connected and env vars set.

Env vars: `DATABASE_URL`, Clerk keys, `ANTHROPIC_API_KEY`, `VOYAGE_API_KEY`, `SENDGRID_API_KEY`, `SENDGRID_FROM`, `SENDGRID_WEBHOOK_PUBLIC_KEY`, `BLOB_READ_WRITE_TOKEN`, `APP_URL`, `E2E_BYPASS_CLERK`.

## Verification
- **Unit tests (Vitest).**
  - Scoring blend and skill coverage.
  - zod validation of the extraction output against recorded Claude fixtures.
  - Slot-finding logic against canned freebusy responses.
  - The idempotent stage guards.
- **Pipeline end-to-end (local).**
  - `npm run db:seed`, then upload the fixture resumes to a seeded JD.
  - Check `npx workflow inspect runs` (or the Workflow web UI) shows steps 1–4 finished and the run paused on the approval hook.
  - The Kanban shows ranked cards. The strong-fit fixture should score above the weak-fit one.
- **Approval → booking.**
  - Approve a draft: with SendGrid unconfigured the email is logged, and with a sandbox key it is delivered.
  - Open the `/book/<token>` link and pick a slot. A real Google Calendar event with a Meet link and a candidate invite should appear, and the stage should move to SCHEDULED.
  - For reminder checks, temporarily shorten the sleep durations with an env override.
- **Playwright** with `E2E_BYPASS_CLERK=1` and fixture-mode external clients:
  - The upload → card appears → approve → book flow.
  - Reject ends the run.
- **Deployed.** Repeat the approval → booking run on the Vercel preview URL. Then check Workflow run observability in the Vercel dashboard.
