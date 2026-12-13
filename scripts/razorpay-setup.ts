/**
 * Idempotent: finds (or creates) the Razorpay "Pro" monthly plan for this app and, when DATABASE_URL is set,
 * stores its id on the PRO Plan row. Run with `npm run razorpay:setup`. Prints the plan id, never secrets.
 */
import Razorpay from "razorpay";
import { PrismaClient } from "@prisma/client";
import { PLAN_DEFAULTS } from "../src/lib/plans";

const APP_TAG = "recruiting-swarm";
const PRO = PLAN_DEFAULTS.PRO;

type RzpPlan = { id: string; period: string; interval: number; item: { amount: number | string }; notes?: unknown };

const isOurs = (p: RzpPlan) => {
  const notes = p.notes && !Array.isArray(p.notes) ? (p.notes as Record<string, unknown>) : {};
  return notes.app === APP_TAG && Number(p.item?.amount) === PRO.pricePaise && p.period === "monthly" && p.interval === 1;
};

async function findExisting(rzp: Razorpay): Promise<RzpPlan | null> {
  const count = 100;
  for (let skip = 0; ; skip += count) {
    const page = await rzp.plans.all({ count, skip });
    const items = (page.items ?? []) as unknown as RzpPlan[];
    const hit = items.find(isOurs);
    if (hit) return hit;
    if (items.length < count) return null;
  }
}

async function main() {
  const keyId = (process.env.RAZORPAY_KEY_ID ?? "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET ?? "").trim();
  if (!keyId || !keySecret) {
    console.error("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set (e.g. in .env.local).");
    process.exitCode = 1;
    return;
  }
  const rzp = new Razorpay({ key_id: keyId, key_secret: keySecret });

  let plan = await findExisting(rzp);
  let action = "reused";
  if (!plan) {
    plan = (await rzp.plans.create({
      period: "monthly",
      interval: 1,
      item: { name: PRO.name, amount: PRO.pricePaise, currency: PRO.currency },
      notes: { app: APP_TAG },
    })) as unknown as RzpPlan;
    action = "created";
  }
  console.log(`Razorpay Pro plan ${action}: ${plan.id}`);

  if ((process.env.DATABASE_URL ?? "").trim()) {
    const prisma = new PrismaClient();
    try {
      await prisma.plan.upsert({
        where: { tier: "PRO" },
        create: {
          tier: "PRO",
          name: PRO.name,
          pricePaise: PRO.pricePaise,
          currency: PRO.currency,
          monthlyTokenQuota: PRO.monthlyTokenQuota,
          razorpayPlanId: plan.id,
        },
        update: { razorpayPlanId: plan.id },
      });
      console.log("Plan PRO row updated with razorpayPlanId.");
    } finally {
      await prisma.$disconnect();
    }
  } else {
    console.log("DATABASE_URL not set: skipped the Plan table.");
  }
  console.log(`Set RAZORPAY_PRO_PLAN_ID=${plan.id} in .env.local and on Vercel.`);
}

main().catch((err: unknown) => {
  const e = err as { statusCode?: unknown; error?: { description?: string } };
  console.error("razorpay:setup failed:", e?.error?.description ?? (err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
