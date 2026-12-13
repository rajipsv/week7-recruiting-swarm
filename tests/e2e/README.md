# E2E tests

1. Put a Postgres `DATABASE_URL` in `.env.local` (pgvector enabled); the specs skip without `DATABASE_URL`.
2. Apply migrations: `npm run db:deploy`, then seed the jobs: `npm run db:seed` (needs `seed_job_fullstack`).
3. Generate fixture PDFs if missing: `npm run fixtures:pdf`.
4. Run `npx playwright install chromium` once, then `npm run test:e2e` (starts `next dev` on port 3100 in fixture mode with Clerk bypassed).
5. The recruiter is `user_e2e_recruiter`; set `SEED_RECRUITER_ID` only if you seed for a real user.
