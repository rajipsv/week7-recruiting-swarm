import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { subFind, planFind, periodFind } = vi.hoisted(() => ({
  subFind: vi.fn(),
  planFind: vi.fn(),
  periodFind: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    subscription: { findUnique: subFind },
    plan: { findUnique: planFind },
    usagePeriod: { findUnique: periodFind },
  },
}));

import { fail, withErrors } from "@/lib/api";
import { QuotaExceededError, assertQuota, getUsage } from "@/lib/quota";

const now = new Date("2026-12-13T10:00:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  subFind.mockResolvedValue(null);
  planFind.mockResolvedValue(null);
  periodFind.mockResolvedValue(null);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("getUsage", () => {
  it("is 0 when there is no UsagePeriod row, and reads the row keyed by periodStart", async () => {
    const u = await getUsage("u1", now);
    expect(u.tokensUsed).toBe(0);
    expect(periodFind).toHaveBeenCalledWith({
      where: { ownerId_periodStart: { ownerId: "u1", periodStart: new Date("2026-12-01T00:00:00.000Z") } },
    });
  });

  it("returns tokensUsed from the row", async () => {
    periodFind.mockResolvedValue({ tokensUsed: 1234 });
    expect((await getUsage("u1", now)).tokensUsed).toBe(1234);
  });
});

describe("assertQuota (FREE, 200,000)", () => {
  it("passes when under the quota", async () => {
    periodFind.mockResolvedValue({ tokensUsed: 100_000 });
    await expect(assertQuota("u1", 12_000, now)).resolves.toBeUndefined();
  });

  it("passes when exactly at the quota after the request", async () => {
    periodFind.mockResolvedValue({ tokensUsed: 188_000 });
    await expect(assertQuota("u1", 12_000, now)).resolves.toBeUndefined();
  });

  it("throws QuotaExceededError with details when over", async () => {
    periodFind.mockResolvedValue({ tokensUsed: 188_001 });
    const err = await assertQuota("u1", 12_000, now).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuotaExceededError);
    expect((err as QuotaExceededError).details).toEqual({
      tier: "FREE",
      tokensUsed: 188_001,
      tokenQuota: 200_000,
      requested: 12_000,
      resetsAt: "2027-01-01T00:00:00.000Z",
    });
  });

  it("throws for a 1-token check once the quota is used up", async () => {
    periodFind.mockResolvedValue({ tokensUsed: 200_000 });
    await expect(assertQuota("u1", 1, now)).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it("uses the PRO quota and period for an active PRO subscription", async () => {
    subFind.mockResolvedValue({
      tier: "PRO",
      status: "ACTIVE",
      currentPeriodStart: new Date("2026-11-20T06:00:00Z"),
      currentPeriodEnd: new Date("2026-12-20T06:00:00Z"),
      cancelAtPeriodEnd: false,
      razorpaySubscriptionId: "sub_1",
    });
    periodFind.mockResolvedValue({ tokensUsed: 1_200_000 });
    await expect(assertQuota("u1", 12_000, now)).resolves.toBeUndefined();
    periodFind.mockResolvedValue({ tokensUsed: 4_999_999 });
    const err = (await assertQuota("u1", 2, now).catch((e: unknown) => e)) as QuotaExceededError;
    expect(err.details).toMatchObject({ tier: "PRO", tokenQuota: 5_000_000, resetsAt: "2026-12-20T06:00:00.000Z" });
  });
});

describe("withErrors + QuotaExceededError", () => {
  it("maps to 402 QUOTA_EXCEEDED with details", async () => {
    const details = { tier: "FREE" as const, tokensUsed: 199_000, tokenQuota: 200_000, requested: 12_000, resetsAt: "2027-01-01T00:00:00.000Z" };
    const handler = withErrors(async (_req: Request) => {
      throw new QuotaExceededError(details);
    });
    const res = await handler(new Request("http://localhost/api/jobs/j1/resumes"));
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({
      success: false,
      code: "QUOTA_EXCEEDED",
      error: "Monthly token limit reached. Upgrade to Pro to keep going.",
      details,
    });
    // Matches what fail() would build directly.
    expect(fail("QUOTA_EXCEEDED", "x").status).toBe(402);
  });

  it("still turns other errors into 500 INTERNAL", async () => {
    const handler = withErrors(async () => {
      throw new Error("boom");
    });
    expect((await handler()).status).toBe(500);
  });
});
