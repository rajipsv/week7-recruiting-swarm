"use client";
import { useId } from "react";
import { AlertTriangle, OctagonAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatPeriodDate, formatTokens, usageFraction, usageLevel, usagePercent } from "./usage";

const FILL = {
  ok: "bg-blue-600",
  warn: "bg-amber-500",
  over: "bg-red-600",
} as const;

/** Accessible token usage bar: role=progressbar plus a visible text label (color is never the only signal). */
export function UsageMeter({
  used,
  quota,
  resetsAt,
  label = "Claude tokens this period",
}: {
  used: number;
  quota: number;
  resetsAt?: string;
  label?: string;
}) {
  const labelId = useId();
  const level = usageLevel(used, quota);
  const pct = usagePercent(used, quota);
  const width = Math.min(100, usageFraction(used, quota) * 100);
  const text = `${formatTokens(used)} of ${formatTokens(quota)} tokens`;

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span id={labelId} className="text-sm font-medium text-slate-800">
          {label}
        </span>
        <span className="text-sm tabular-nums text-slate-700">
          {text} <span className="text-slate-500">({pct}%)</span>
        </span>
      </div>
      <div
        role="progressbar"
        aria-labelledby={labelId}
        aria-valuemin={0}
        aria-valuemax={quota}
        aria-valuenow={Math.min(used, quota)}
        aria-valuetext={`${text} used (${pct}%)`}
        className="mt-1.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-200"
      >
        <div className={cn("h-full rounded-full transition-[width] duration-500", FILL[level])} style={{ width: `${width}%` }} />
      </div>
      {level === "warn" && (
        <p className="mt-2 flex items-start gap-1.5 text-sm text-amber-900">
          <AlertTriangle size={16} aria-hidden className="mt-0.5 shrink-0" />
          <span>
            You have used {pct}% of this month&apos;s tokens.
            {resetsAt && <> Usage resets on {formatPeriodDate(resetsAt)}.</>}
          </span>
        </p>
      )}
      {level === "over" && (
        <p className="mt-2 flex items-start gap-1.5 text-sm text-red-800">
          <OctagonAlert size={16} aria-hidden className="mt-0.5 shrink-0" />
          <span>
            Monthly token limit reached. New resumes will not be processed
            {resetsAt ? <> until {formatPeriodDate(resetsAt)}</> : null} unless you upgrade.
          </span>
        </p>
      )}
    </div>
  );
}
