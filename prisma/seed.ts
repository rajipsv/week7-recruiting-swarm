/**
 * Idempotent seed. Run with `npm run db:seed`.
 *
 * 1. Upserts the two fixture jobs for the seed recruiter and embeds each JD (best-effort).
 * 2. Billing (W08): upserts the FREE and PRO plans, and three demo recruiters with a subscription,
 *    a usage period for the current billing period, the usage events behind it, and (Pro) payments.
 *
 * Re-running resets the three demo recruiters' current period to the seeded numbers; nothing is duplicated.
 * This file computes billing periods itself (same rules as src/lib/subscription.ts) so it does not depend on
 * the app's runtime modules.
 */
import { readFileSync } from "fs";
import { join, resolve } from "path";
import { PrismaClient, type Prisma } from "@prisma/client";
import { E2E_RECRUITER_ID } from "../src/lib/env";
import { jobToEmbeddingText } from "../src/lib/embedding-text";
import { embed } from "../src/lib/voyage";
import { setEmbedding } from "../src/lib/vector";
import { FIXTURE_TOKENS, PLAN_DEFAULTS, formatPaise, type Tier } from "../src/lib/plans";

type JobFixture = {
  id: string;
  title: string;
  description: string;
  requiredSkills: string[];
  minYears: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const CLAUDE_MODEL = "claude-sonnet-5-5";
const VOYAGE_MODEL = "voyage-3.5";

/** UTC calendar month containing `now`: [1st 00:00Z, next 1st 00:00Z). Same rule as calendarMonth(). */
function calendarMonth(now: Date): { start: Date; end: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start, end };
}

/** Seeded Pro cycle: started 10 days ago, ends 20 days from now (whole UTC days, so same-day re-runs match). */
function proPeriod(now: Date): { start: Date; end: Date } {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { start: new Date(today - 10 * DAY_MS), end: new Date(today + 20 * DAY_MS) };
}

type SeedOwner = {
  ownerId: string;
  tier: Tier;
  tokensUsed: number;
  razorpaySubscriptionId: string | null;
  demonstrates: string;
};

const SEED_OWNERS: SeedOwner[] = [
  {
    ownerId: E2E_RECRUITER_ID,
    tier: "FREE",
    tokensUsed: 20_000,
    razorpaySubscriptionId: null,
    demonstrates: "Free, plenty of room (E2E recruiter)",
  },
  {
    ownerId: "user_seed_free_limit",
    tier: "FREE",
    tokensUsed: 199_000,
    razorpaySubscriptionId: null,
    demonstrates: "Free, next resume upload is blocked",
  },
  {
    ownerId: "user_seed_pro",
    tier: "PRO",
    tokensUsed: 1_200_000,
    razorpaySubscriptionId: "sub_seed_pro",
    demonstrates: "Pro, active, two captured payments",
  },
];

/**
 * Deterministic usage events whose billedTokens sum to exactly `total`: (parse 9,000 + draft 3,000) per resume,
 * a final parse for the remainder, and one Voyage embed row with billedTokens 0. Spread evenly over [from, to).
 */
function buildUsageEvents(ownerId: string, total: number, from: Date, to: Date): Prisma.UsageEventCreateManyInput[] {
  type Row = { provider: string; operation: string; model: string; billed: number; output: number };
  const rows: Row[] = [];
  const perResume = FIXTURE_TOKENS.parse + FIXTURE_TOKENS.draft;
  let remaining = total;
  while (remaining >= perResume) {
    rows.push({ provider: "anthropic", operation: "parse", model: CLAUDE_MODEL, billed: FIXTURE_TOKENS.parse, output: 1_200 });
    rows.push({ provider: "anthropic", operation: "draft", model: CLAUDE_MODEL, billed: FIXTURE_TOKENS.draft, output: 600 });
    remaining -= perResume;
  }
  if (remaining > 0) {
    rows.push({ provider: "anthropic", operation: "parse", model: CLAUDE_MODEL, billed: remaining, output: Math.min(1_200, remaining) });
  }
  rows.push({ provider: "voyage", operation: "embed", model: VOYAGE_MODEL, billed: 0, output: 0 });

  const span = Math.max(to.getTime() - from.getTime(), 1);
  const step = Math.floor(span / (rows.length + 1));
  return rows.map((r, i) => ({
    id: `seed_ue_${ownerId}_${i + 1}`,
    ownerId,
    provider: r.provider,
    operation: r.operation,
    model: r.model,
    inputTokens: r.provider === "voyage" ? 1_500 : r.billed - r.output,
    outputTokens: r.output,
    billedTokens: r.billed,
    createdAt: new Date(from.getTime() + step * (i + 1)),
  }));
}

async function seedJobs(prisma: PrismaClient) {
  const recruiterId = process.env.SEED_RECRUITER_ID?.trim() || E2E_RECRUITER_ID;
  const jobs: JobFixture[] = JSON.parse(readFileSync(join(resolve(process.cwd()), "fixtures", "jobs.json"), "utf8"));
  const summary: string[] = [];

  for (const j of jobs) {
    const data = {
      recruiterId,
      title: j.title,
      description: j.description,
      requiredSkills: j.requiredSkills,
      minYears: j.minYears,
    };
    await prisma.job.upsert({ where: { id: j.id }, create: { id: j.id, ...data }, update: data });

    let embedded = false;
    try {
      const [vec] = await embed([jobToEmbeddingText(j)], "document");
      await setEmbedding("Job", j.id, vec);
      embedded = true;
    } catch (err) {
      console.warn(`[seed] embedding failed for ${j.id}:`, err instanceof Error ? err.message : err);
    }
    summary.push(`${j.id} "${j.title}" (embedding: ${embedded ? "ok" : "skipped"})`);
  }

  console.log(`[seed] recruiter ${recruiterId}: upserted ${summary.length} jobs`);
  for (const s of summary) console.log(`  - ${s}`);
}

async function seedPlans(prisma: PrismaClient) {
  const proPlanId = process.env.RAZORPAY_PRO_PLAN_ID?.trim() || null;
  for (const tier of ["FREE", "PRO"] as const) {
    const p = PLAN_DEFAULTS[tier];
    const data = {
      name: p.name,
      pricePaise: p.pricePaise,
      currency: p.currency,
      monthlyTokenQuota: p.monthlyTokenQuota,
      razorpayPlanId: tier === "PRO" ? proPlanId : null,
    };
    await prisma.plan.upsert({ where: { tier }, create: { tier, ...data }, update: data });
  }
  console.log(
    `[seed] plans: Free ${formatPaise(PLAN_DEFAULTS.FREE.pricePaise)}, Pro ${formatPaise(PLAN_DEFAULTS.PRO.pricePaise)}/month` +
      ` (Pro Razorpay plan id ${proPlanId ? "set" : "not set; run npm run razorpay:setup"})`,
  );
}

type SummaryRow = { owner: string; tier: Tier; used: number; quota: number; period: string; demonstrates: string };

async function seedOwner(prisma: PrismaClient, o: SeedOwner, now: Date): Promise<SummaryRow> {
  const { start, end } = o.tier === "PRO" ? proPeriod(now) : calendarMonth(now);
  const events = buildUsageEvents(o.ownerId, o.tokensUsed, start, now < end ? now : end);
  const billedSum = events.reduce((s, e) => s + e.billedTokens, 0);
  if (billedSum !== o.tokensUsed) throw new Error(`seed bug: events for ${o.ownerId} sum to ${billedSum}, expected ${o.tokensUsed}`);

  const sub = {
    tier: o.tier,
    status: "ACTIVE" as const,
    razorpaySubscriptionId: o.razorpaySubscriptionId,
    razorpayCustomerId: null,
    currentPeriodStart: o.tier === "PRO" ? start : null,
    currentPeriodEnd: o.tier === "PRO" ? end : null,
    cancelAtPeriodEnd: false,
    lastEventAt: o.tier === "PRO" ? start : null,
  };

  await prisma.$transaction(async (tx) => {
    await tx.subscription.upsert({ where: { ownerId: o.ownerId }, create: { ownerId: o.ownerId, ...sub }, update: sub });

    // Reset this period's usage to the seeded numbers: drop the seed's own rows from earlier runs and any
    // events recorded in this period (these are demo users), then recreate them.
    await tx.usageEvent.deleteMany({
      where: {
        ownerId: o.ownerId,
        OR: [{ id: { startsWith: `seed_ue_${o.ownerId}_` } }, { createdAt: { gte: start, lt: end } }],
      },
    });
    await tx.usageEvent.createMany({ data: events });

    // Pro's seeded period moves with the date; drop seed-era period rows that are not the current one.
    if (o.tier === "PRO") {
      await tx.usagePeriod.deleteMany({ where: { ownerId: o.ownerId, periodStart: { not: start } } });
    }
    await tx.usagePeriod.upsert({
      where: { ownerId_periodStart: { ownerId: o.ownerId, periodStart: start } },
      create: { ownerId: o.ownerId, periodStart: start, tokensUsed: o.tokensUsed },
      update: { tokensUsed: o.tokensUsed },
    });

    if (o.tier === "PRO") {
      const payments = [
        { id: "pay_seed_pro_1", createdAt: new Date(start.getTime() - 30 * DAY_MS) },
        { id: "pay_seed_pro_2", createdAt: start },
      ];
      for (const p of payments) {
        const data = {
          ownerId: o.ownerId,
          razorpaySubscriptionId: o.razorpaySubscriptionId,
          amountPaise: PLAN_DEFAULTS.PRO.pricePaise,
          currency: "INR",
          status: "captured",
          createdAt: p.createdAt,
        };
        await tx.payment.upsert({ where: { id: p.id }, create: { id: p.id, ...data }, update: data });
      }
    }
  });

  const plan = await prisma.plan.findUnique({ where: { tier: o.tier } });
  return {
    owner: o.ownerId,
    tier: o.tier,
    used: o.tokensUsed,
    quota: plan?.monthlyTokenQuota ?? PLAN_DEFAULTS[o.tier].monthlyTokenQuota,
    period: `${start.toISOString().slice(0, 10)} → ${end.toISOString().slice(0, 10)}`,
    demonstrates: o.demonstrates,
  };
}

function printTable(rows: SummaryRow[]) {
  const fmt = (n: number) => n.toLocaleString("en-IN");
  const cells = rows.map((r) => [r.owner, r.tier, `${fmt(r.used)} / ${fmt(r.quota)}`, r.period, r.demonstrates]);
  const header = ["owner", "tier", "used / quota", "period (UTC, end exclusive)", "demonstrates"];
  const widths = header.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (c: string[]) => "  " + c.map((v, i) => v.padEnd(widths[i])).join("  ");
  console.log("[seed] billing:");
  console.log(line(header));
  console.log(line(widths.map((w) => "-".repeat(w))));
  for (const c of cells) console.log(line(c));
}

async function main() {
  const prisma = new PrismaClient();
  try {
    await seedJobs(prisma);
    await seedPlans(prisma);
    const now = new Date();
    const rows: SummaryRow[] = [];
    for (const o of SEED_OWNERS) rows.push(await seedOwner(prisma, o, now));
    printTable(rows);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
