import { beforeEach, describe, expect, it, vi } from "vitest";

const { subFind, planFind } = vi.hoisted(() => ({ subFind: vi.fn(), planFind: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: { subscription: { findUnique: subFind }, plan: { findUnique: planFind } },
}));

import { PLAN_DEFAULTS } from "@/lib/plans";
import { calendarMonth, effectiveTier, getPlan, getSubscription } from "@/lib/subscription";

beforeEach(() => {
  vi.clearAllMocks();
  subFind.mockResolvedValue(null);
  planFind.mockResolvedValue(null);
});

const iso = (d: Date) => d.toISOString();

describe("calendarMonth", () => {
  it("covers [first day 00:00Z, first of next month 00:00Z)", () => {
    const { start, end } = calendarMonth(new Date("2026-12-13T10:20:30Z"));
    expect(iso(start)).toBe("2026-12-01T00:00:00.000Z");
    expect(iso(end)).toBe("2027-01-01T00:00:00.000Z");
  });

  it("puts the first instant of a month in that month", () => {
    const { start } = calendarMonth(new Date("2026-03-01T00:00:00.000Z"));
    expect(iso(start)).toBe("2026-03-01T00:00:00.000Z");
  });

  it("puts the last instant of a month in that month", () => {
    const { start, end } = calendarMonth(new Date("2026-02-28T23:59:59.999Z"));
    expect(iso(start)).toBe("2026-02-01T00:00:00.000Z");
    expect(iso(end)).toBe("2026-03-01T00:00:00.000Z");
  });

  it("uses UTC, not local time", () => {
    // 2026-05-31T23:30 in UTC is already June 1st in IST; the period is still May.
    const { start } = calendarMonth(new Date("2026-05-31T23:30:00Z"));
    expect(iso(start)).toBe("2026-05-01T00:00:00.000Z");
  });

  it("handles leap years", () => {
    const { end } = calendarMonth(new Date("2028-02-29T12:00:00Z"));
    expect(iso(end)).toBe("2028-03-01T00:00:00.000Z");
  });
});

describe("effectiveTier", () => {
  it("is FREE with no row", () => expect(effectiveTier(null)).toBe("FREE"));

  it.each([
    ["ACTIVE", "PRO"],
    ["AUTHENTICATED", "PRO"],
    ["PENDING", "PRO"],
    ["CREATED", "FREE"],
    ["HALTED", "FREE"],
    ["PAUSED", "FREE"],
    ["CANCELLED", "FREE"],
    ["COMPLETED", "FREE"],
    ["EXPIRED", "FREE"],
  ] as const)("PRO + %s -> %s", (status, tier) => {
    expect(effectiveTier({ tier: "PRO", status })).toBe(tier);
  });

  it("expires once currentPeriodEnd <= now", () => {
    const end = new Date("2026-12-20T00:00:00Z");
    const row = { tier: "PRO", status: "ACTIVE", currentPeriodEnd: end } as const;
    expect(effectiveTier(row, new Date("2026-12-19T23:59:59.999Z"))).toBe("PRO");
    expect(effectiveTier(row, end)).toBe("FREE");
    expect(effectiveTier(row, new Date("2027-01-01T00:00:00Z"))).toBe("FREE");
  });

  it("no end date (or null) never expires; default now is the current time", () => {
    expect(effectiveTier({ tier: "PRO", status: "ACTIVE", currentPeriodEnd: null }, new Date("2099-01-01"))).toBe("PRO");
    expect(effectiveTier({ tier: "PRO", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 60_000) })).toBe("PRO");
    expect(effectiveTier({ tier: "PRO", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() - 60_000) })).toBe("FREE");
  });

  it("an unexpired period does not rescue a non-granting status", () => {
    expect(effectiveTier({ tier: "PRO", status: "HALTED", currentPeriodEnd: new Date("2099-01-01") }, new Date("2026-12-13"))).toBe("FREE");
  });

  it("FREE stays FREE whatever the status", () => {
    expect(effectiveTier({ tier: "FREE", status: "ACTIVE" })).toBe("FREE");
    expect(effectiveTier({ tier: "FREE", status: "AUTHENTICATED" })).toBe("FREE");
  });
});

describe("getPlan", () => {
  it("falls back to PLAN_DEFAULTS when there is no row", async () => {
    expect(await getPlan("PRO")).toEqual({ ...PLAN_DEFAULTS.PRO, razorpayPlanId: null });
  });

  it("prefers the Plan row", async () => {
    planFind.mockResolvedValue({ tier: "PRO", name: "Pro+", pricePaise: 49_900, currency: "INR", monthlyTokenQuota: 1_000, razorpayPlanId: "plan_x" });
    expect(await getPlan("PRO")).toMatchObject({ name: "Pro+", pricePaise: 49_900, monthlyTokenQuota: 1_000, razorpayPlanId: "plan_x" });
  });
});

describe("getSubscription", () => {
  const now = new Date("2026-12-13T10:00:00Z");

  it("treats a missing row as FREE / ACTIVE on the calendar month", async () => {
    const s = await getSubscription("u1", now);
    expect(s).toMatchObject({
      ownerId: "u1",
      tier: "FREE",
      status: "ACTIVE",
      planName: "Free",
      pricePaise: 0,
      tokenQuota: 200_000,
      cancelAtPeriodEnd: false,
      razorpaySubscriptionId: null,
    });
    expect(iso(s.periodStart)).toBe("2026-12-01T00:00:00.000Z");
    expect(iso(s.periodEnd)).toBe("2027-01-01T00:00:00.000Z");
  });

  it("uses the Razorpay period for an active PRO subscription", async () => {
    subFind.mockResolvedValue({
      ownerId: "u1",
      tier: "PRO",
      status: "ACTIVE",
      currentPeriodStart: new Date("2026-11-20T06:00:00Z"),
      currentPeriodEnd: new Date("2026-12-20T06:00:00Z"),
      cancelAtPeriodEnd: true,
      razorpaySubscriptionId: "sub_1",
    });
    const s = await getSubscription("u1", now);
    expect(s).toMatchObject({ tier: "PRO", tokenQuota: 5_000_000, cancelAtPeriodEnd: true, razorpaySubscriptionId: "sub_1" });
    expect(iso(s.periodStart)).toBe("2026-11-20T06:00:00.000Z");
    expect(iso(s.periodEnd)).toBe("2026-12-20T06:00:00.000Z");
  });

  it("PRO without period dates uses the calendar month", async () => {
    subFind.mockResolvedValue({ tier: "PRO", status: "AUTHENTICATED", currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, razorpaySubscriptionId: "sub_1" });
    const s = await getSubscription("u1", now);
    expect(s.tier).toBe("PRO");
    expect(iso(s.periodStart)).toBe("2026-12-01T00:00:00.000Z");
  });

  it("an ended PRO period (order expired, or renewal webhook late) is FREE on the calendar month", async () => {
    subFind.mockResolvedValue({
      tier: "PRO",
      status: "PENDING",
      currentPeriodStart: new Date("2026-10-20T06:00:00Z"),
      currentPeriodEnd: new Date("2026-11-20T06:00:00Z"),
      cancelAtPeriodEnd: false,
      razorpaySubscriptionId: "sub_1",
    });
    const s = await getSubscription("u1", now);
    expect(s).toMatchObject({ tier: "FREE", tokenQuota: 200_000, status: "PENDING" });
    expect(iso(s.periodStart)).toBe("2026-12-01T00:00:00.000Z");
  });

  it("order-mode PRO (no subscription id) uses its paid window as the usage period", async () => {
    subFind.mockResolvedValue({
      tier: "PRO",
      status: "ACTIVE",
      currentPeriodStart: new Date("2026-12-01T09:00:00Z"),
      currentPeriodEnd: new Date("2027-01-30T09:00:00Z"), // extended once: 60 days
      cancelAtPeriodEnd: false,
      razorpaySubscriptionId: null,
    });
    const s = await getSubscription("u1", now);
    expect(s).toMatchObject({ tier: "PRO", tokenQuota: 5_000_000 });
    expect(iso(s.periodStart)).toBe("2026-12-01T09:00:00.000Z");
    expect(iso(s.periodEnd)).toBe("2027-01-30T09:00:00.000Z");
  });

  it("order-mode PRO flips to FREE exactly at currentPeriodEnd", async () => {
    const end = new Date("2026-12-31T09:00:00Z");
    subFind.mockResolvedValue({ tier: "PRO", status: "ACTIVE", currentPeriodStart: new Date("2026-12-01T09:00:00Z"), currentPeriodEnd: end, cancelAtPeriodEnd: false, razorpaySubscriptionId: null });
    expect((await getSubscription("u1", new Date(end.getTime() - 1))).tier).toBe("PRO");
    const after = await getSubscription("u1", end);
    expect(after.tier).toBe("FREE");
    expect(iso(after.periodStart)).toBe("2026-12-01T00:00:00.000Z");
  });

  it("a halted PRO row is FREE with the free quota and calendar month, keeping its status", async () => {
    subFind.mockResolvedValue({
      tier: "PRO",
      status: "HALTED",
      currentPeriodStart: new Date("2026-11-20T06:00:00Z"),
      currentPeriodEnd: new Date("2026-12-20T06:00:00Z"),
      cancelAtPeriodEnd: false,
      razorpaySubscriptionId: "sub_1",
    });
    const s = await getSubscription("u1", now);
    expect(s).toMatchObject({ tier: "FREE", status: "HALTED", tokenQuota: 200_000 });
    expect(iso(s.periodStart)).toBe("2026-12-01T00:00:00.000Z");
  });
});
