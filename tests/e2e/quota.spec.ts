import { expect, test } from "@playwright/test";
import { resolve } from "path";
import { PrismaClient, type Subscription } from "@prisma/client";
import { PLAN_DEFAULTS, TOKENS_PER_RESUME_ESTIMATE } from "../../src/lib/plans";

/**
 * Quota enforcement: a Free recruiter at the monthly limit cannot upload a resume.
 *
 * E2E_BYPASS_CLERK always signs in as the fixed `user_e2e_recruiter` (src/lib/env.ts), so the app cannot act as the
 * seeded `user_seed_free_limit`. Instead this spec puts `user_e2e_recruiter` in the same state as that seed user
 * (Free, ACTIVE, 199,000 of 200,000 tokens used this UTC month) in beforeAll, and restores the original
 * Subscription and UsagePeriod rows in afterAll.
 */

const JOB_ID = "seed_job_fullstack";
const JOB_URL = `/dashboard/jobs/${JOB_ID}`;
const OWNER_ID = "user_e2e_recruiter"; // E2E_RECRUITER_ID
const RESUME = resolve(process.cwd(), "fixtures", "resumes", "sara-iqbal-data.pdf");

test.skip(!process.env.DATABASE_URL, "DATABASE_URL is not set (put a Neon URL in .env.local): E2E needs a real Postgres.");

/** Same rule as calendarMonth() in src/lib/subscription.ts. */
function calendarMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

test.describe.serial("quota", () => {
  let prisma: PrismaClient;
  let periodStart: Date;
  let originalSub: Subscription | null = null;
  let originalTokensUsed: number | null = null;

  test.beforeAll(async () => {
    prisma = new PrismaClient();
    periodStart = calendarMonthStart(new Date());

    originalSub = await prisma.subscription.findUnique({ where: { ownerId: OWNER_ID } });
    const period = await prisma.usagePeriod.findUnique({
      where: { ownerId_periodStart: { ownerId: OWNER_ID, periodStart } },
    });
    originalTokensUsed = period?.tokensUsed ?? null;

    const free = await prisma.plan.findUnique({ where: { tier: "FREE" } });
    const quota = free?.monthlyTokenQuota ?? PLAN_DEFAULTS.FREE.monthlyTokenQuota;
    const nearLimit = quota - 1_000; // 199,000 with the default plan: one more resume (12,000) does not fit
    expect(nearLimit + TOKENS_PER_RESUME_ESTIMATE).toBeGreaterThan(quota);

    const freeState = {
      tier: "FREE" as const,
      status: "ACTIVE" as const,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    };
    await prisma.subscription.upsert({
      where: { ownerId: OWNER_ID },
      create: { ownerId: OWNER_ID, ...freeState },
      update: freeState,
    });
    await prisma.usagePeriod.upsert({
      where: { ownerId_periodStart: { ownerId: OWNER_ID, periodStart } },
      create: { ownerId: OWNER_ID, periodStart, tokensUsed: nearLimit },
      update: { tokensUsed: nearLimit },
    });
  });

  test.afterAll(async () => {
    if (!prisma) return;
    try {
      const key = { ownerId_periodStart: { ownerId: OWNER_ID, periodStart } };
      if (originalTokensUsed === null) await prisma.usagePeriod.deleteMany({ where: { ownerId: OWNER_ID, periodStart } });
      else await prisma.usagePeriod.update({ where: key, data: { tokensUsed: originalTokensUsed } });

      if (originalSub === null) {
        await prisma.subscription.deleteMany({ where: { ownerId: OWNER_ID } });
      } else {
        const { ownerId: _ownerId, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = originalSub;
        await prisma.subscription.update({ where: { ownerId: OWNER_ID }, data: rest });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  test("upload at the Free limit is blocked with an Upgrade link and creates nothing", async ({ page }) => {
    const before = await prisma.application.count({ where: { jobId: JOB_ID } });

    await page.goto(JOB_URL);
    await expect(page.getByTestId("upload-input")).toBeAttached();

    const responsePromise = page.waitForResponse(
      (r) => r.url().includes(`/api/jobs/${JOB_ID}/resumes`) && r.request().method() === "POST",
    );
    await page.getByTestId("upload-input").setInputFiles(RESUME);
    const res = await responsePromise;

    expect(res.status()).toBe(402);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe("QUOTA_EXCEEDED");
    expect(body.details.tier).toBe("FREE");
    expect(body.details.requested).toBe(TOKENS_PER_RESUME_ESTIMATE);

    await expect(page.getByText(/monthly token limit reached/i).first()).toBeVisible();
    const upgrade = page.getByRole("link", { name: /upgrade/i }).first();
    await expect(upgrade).toBeVisible();
    await expect(upgrade).toHaveAttribute("href", /\/dashboard\/billing/);

    const after = await prisma.application.count({ where: { jobId: JOB_ID } });
    expect(after).toBe(before);
  });

  test("seeded user_seed_free_limit is over the limit for one more resume", async () => {
    const period = await prisma.usagePeriod.findUnique({
      where: { ownerId_periodStart: { ownerId: "user_seed_free_limit", periodStart } },
    });
    test.skip(!period, "user_seed_free_limit is not seeded for this month (run npm run db:seed).");
    const free = await prisma.plan.findUnique({ where: { tier: "FREE" } });
    const quota = free?.monthlyTokenQuota ?? PLAN_DEFAULTS.FREE.monthlyTokenQuota;
    expect(period!.tokensUsed + TOKENS_PER_RESUME_ESTIMATE).toBeGreaterThan(quota);

    const events = await prisma.usageEvent.aggregate({
      where: { ownerId: "user_seed_free_limit", createdAt: { gte: periodStart } },
      _sum: { billedTokens: true },
    });
    expect(events._sum.billedTokens).toBe(period!.tokensUsed);
  });
});
