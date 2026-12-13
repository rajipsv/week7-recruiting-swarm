"use client";
import Link from "next/link";
import useSWR from "swr";
import type { BillingSummaryDto } from "@/lib/plans";
import { fetcher } from "./fetcher";
import { cn } from "@/lib/utils";
import { chipLabel, usageLevel, usagePercent } from "./usage";

const TONE = {
  ok: "bg-slate-100 text-slate-700 hover:bg-slate-200",
  warn: "bg-amber-100 text-amber-900 hover:bg-amber-200",
  over: "bg-red-100 text-red-800 hover:bg-red-200",
} as const;

// Fixed width so the header does not shift between loading, "Free · 7%" and "Pro · 100%".
const BOX =
  "inline-flex h-7 w-24 shrink-0 items-center justify-center rounded-full px-2 text-xs font-medium tabular-nums whitespace-nowrap";

/** Compact plan + usage pill for the dashboard header. Shares the SWR cache with the billing page. */
export function UsageChip() {
  const { data, error } = useSWR<BillingSummaryDto>("/api/billing", fetcher, { refreshInterval: 60_000 });

  if (!data) {
    return (
      <Link
        href="/dashboard/billing"
        data-testid="usage-chip"
        aria-busy={!error}
        className={cn(
          BOX,
          "bg-slate-100 text-slate-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600",
          !error && "animate-pulse",
        )}
      >
        <span aria-hidden>{error ? "Plan" : "…"}</span>
        <span className="sr-only">{error ? "Billing (usage unavailable)" : "Billing (loading usage)"}</span>
      </Link>
    );
  }

  const level = usageLevel(data.tokensUsed, data.tokenQuota);
  const plan = data.tier === "PRO" ? "Pro" : "Free";
  const warning = level === "over" ? " Monthly limit reached." : level === "warn" ? " Approaching the monthly limit." : "";

  return (
    <Link
      href="/dashboard/billing"
      data-testid="usage-chip"
      data-level={level}
      title={`${plan} plan: ${usagePercent(data.tokensUsed, data.tokenQuota)}% of monthly tokens used`}
      className={cn(
        BOX,
        TONE[level],
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600",
      )}
    >
      <span aria-hidden>{chipLabel(data.tier, data.tokensUsed, data.tokenQuota)}</span>
      <span className="sr-only">
        {`${plan} plan, ${usagePercent(data.tokensUsed, data.tokenQuota)}% of monthly tokens used.${warning} View billing.`}
      </span>
    </Link>
  );
}
