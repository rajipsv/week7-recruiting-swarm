import { describe, expect, it } from "vitest";
import {
  activationDone,
  chipLabel,
  daysLeft,
  daysLeftLabel,
  formatPeriodDate,
  formatTokens,
  isQuotaDetails,
  isQuotaFailure,
  planStatus,
  tokensLeft,
  usageFraction,
  usageLevel,
  usagePercent,
} from "@/components/usage";

describe("usage helpers", () => {
  it("formats tokens with grouping", () => {
    expect(formatTokens(143_200)).toBe("143,200");
    expect(formatTokens(-5)).toBe("0");
    expect(formatTokens(Number.NaN)).toBe("0");
  });

  it("computes fraction and guards bad quotas", () => {
    expect(usageFraction(50, 200)).toBe(0.25);
    expect(usageFraction(0, 0)).toBe(0);
    expect(usageFraction(1, 0)).toBe(1);
    expect(usageFraction(-10, 100)).toBe(0);
  });

  it("floors percent and caps at 100", () => {
    expect(usagePercent(143_200, 200_000)).toBe(71);
    expect(usagePercent(199_999, 200_000)).toBe(99);
    expect(usagePercent(200_000, 200_000)).toBe(100);
    expect(usagePercent(260_000, 200_000)).toBe(100);
  });

  it("warns at the warn fraction and errors at 100%", () => {
    expect(usageLevel(159_999, 200_000)).toBe("ok");
    expect(usageLevel(160_000, 200_000)).toBe("warn");
    expect(usageLevel(199_999, 200_000)).toBe("warn");
    expect(usageLevel(200_000, 200_000)).toBe("over");
    expect(usageLevel(250_000, 200_000)).toBe("over");
  });

  it("tokensLeft never goes negative", () => {
    expect(tokensLeft(150, 200)).toBe(50);
    expect(tokensLeft(250, 200)).toBe(0);
  });

  it("builds the chip label", () => {
    expect(chipLabel("FREE", 144_000, 200_000)).toBe("Free · 72%");
    expect(chipLabel("PRO", 1_200_000, 5_000_000)).toBe("Pro · 24%");
  });

  it("formats period dates in UTC", () => {
    expect(formatPeriodDate("2027-01-01T00:00:00.000Z")).toBe("1 Jan 2027");
    expect(formatPeriodDate("not a date")).toBe("—");
  });

  it("maps plan status", () => {
    expect(planStatus("PRO", "ACTIVE", false)).toEqual({ label: "Active", tone: "good" });
    expect(planStatus("PRO", "ACTIVE", true).label).toBe("Cancelling");
    expect(planStatus("PRO", "PENDING", false).tone).toBe("warn");
    expect(planStatus("FREE", "HALTED", false).tone).toBe("bad");
    expect(planStatus("FREE", "CREATED", false).label).toBe("Active");
  });

  it("recognises quota details and failure reasons", () => {
    expect(isQuotaDetails({ tier: "FREE", tokensUsed: 1, tokenQuota: 2, requested: 3, resetsAt: "x" })).toBe(true);
    expect(isQuotaDetails({ tokensUsed: "1" })).toBe(false);
    expect(isQuotaDetails(null)).toBe(false);
    expect(isQuotaFailure("Monthly token limit reached")).toBe(true);
    expect(isQuotaFailure("Parse failed")).toBe(false);
    expect(isQuotaFailure(null)).toBe(false);
  });

  it("counts whole days left, rounding up", () => {
    const now = new Date("2027-01-01T00:00:00.000Z");
    expect(daysLeft("2027-01-31T00:00:00.000Z", now)).toBe(30);
    expect(daysLeft("2027-01-01T03:00:00.000Z", now)).toBe(1);
    expect(daysLeft("2026-12-31T00:00:00.000Z", now)).toBe(0);
    expect(daysLeft("not a date", now)).toBe(0);
    expect(daysLeftLabel(1)).toBe("1 day left");
    expect(daysLeftLabel(12)).toBe("12 days left");
  });

  it("detects activation after an upgrade and after an extension", () => {
    const end = "2027-01-31T00:00:00.000Z";
    const later = "2027-03-02T00:00:00.000Z";
    const earlier = "2027-01-15T00:00:00.000Z";
    // Upgrade from Free: the tier flip is enough, even if the new end is before the old calendar month end.
    expect(activationDone({ tier: "FREE", periodEnd: end }, { wasPro: false, periodEnd: end })).toBe(false);
    expect(activationDone({ tier: "PRO", periodEnd: earlier }, { wasPro: false, periodEnd: end })).toBe(true);
    // Extension while Pro: wait until the end date moves later.
    expect(activationDone({ tier: "PRO", periodEnd: end }, { wasPro: true, periodEnd: end })).toBe(false);
    expect(activationDone({ tier: "PRO", periodEnd: later }, { wasPro: true, periodEnd: end })).toBe(true);
    expect(activationDone(undefined, { wasPro: true, periodEnd: end })).toBe(false);
  });
});
