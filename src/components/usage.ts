/**
 * Pure helpers for the billing UI (no React, no DOM) so they can be unit tested in node.
 */
import { USAGE_WARN_FRACTION, type QuotaExceededDetails, type Tier } from "@/lib/plans";

export type UsageLevel = "ok" | "warn" | "over";
export type Tone = "neutral" | "good" | "warn" | "bad";

/** The failureReason the pipeline writes when the quota stops a resume. */
export const QUOTA_FAILURE_REASON = "Monthly token limit reached";

const tokenFormat = new Intl.NumberFormat("en-US");

/** 143200 -> "143,200". */
export function formatTokens(n: number): string {
  return tokenFormat.format(Math.max(0, Math.round(Number.isFinite(n) ? n : 0)));
}

/** used / quota, never negative. A zero or invalid quota counts as full once anything is used. */
export function usageFraction(used: number, quota: number): number {
  const u = Number.isFinite(used) ? Math.max(0, used) : 0;
  if (!Number.isFinite(quota) || quota <= 0) return u > 0 ? 1 : 0;
  return u / quota;
}

/** Whole percent for display, floored and capped at 100 so "100%" only appears at or over the limit. */
export function usagePercent(used: number, quota: number): number {
  return Math.min(100, Math.floor(usageFraction(used, quota) * 100));
}

export function usageLevel(used: number, quota: number): UsageLevel {
  const f = usageFraction(used, quota);
  if (f >= 1) return "over";
  if (f >= USAGE_WARN_FRACTION) return "warn";
  return "ok";
}

/** Tokens still available this period (0 when at or over the limit). */
export function tokensLeft(used: number, quota: number): number {
  return Math.max(0, Math.round(quota) - Math.round(used));
}

/** "Free · 72%" for the header chip. */
export function chipLabel(tier: Tier, used: number, quota: number): string {
  return `${tier === "PRO" ? "Pro" : "Free"} · ${usagePercent(used, quota)}%`;
}

/** Period dates are UTC boundaries on the server, so format them in UTC: "1 Jan 2027". */
export function formatPeriodDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(d);
}

/** Label and tone for the plan status badge. `tier` is the effective tier from the API. */
export function planStatus(tier: Tier, status: string, cancelAtPeriodEnd: boolean): { label: string; tone: Tone } {
  if (tier === "PRO") {
    if (cancelAtPeriodEnd) return { label: "Cancelling", tone: "warn" };
    if (status === "PENDING") return { label: "Payment pending", tone: "warn" };
    if (status === "AUTHENTICATED") return { label: "Starting", tone: "neutral" };
    return { label: "Active", tone: "good" };
  }
  if (status === "HALTED") return { label: "Pro halted", tone: "bad" };
  if (status === "PAUSED") return { label: "Pro paused", tone: "warn" };
  return { label: "Active", tone: "good" };
}

/** Narrows ApiError.details of a QUOTA_EXCEEDED error. */
export function isQuotaDetails(x: unknown): x is QuotaExceededDetails {
  if (!x || typeof x !== "object") return false;
  const d = x as Record<string, unknown>;
  return typeof d.tokensUsed === "number" && typeof d.tokenQuota === "number";
}

export function isQuotaFailure(reason: string | null | undefined): boolean {
  return !!reason && reason.startsWith(QUOTA_FAILURE_REASON);
}
