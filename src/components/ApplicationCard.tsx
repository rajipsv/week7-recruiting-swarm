"use client";
import { useState } from "react";
import Link from "next/link";
import { AlertTriangle, Loader2, RotateCw } from "lucide-react";
import type { ApplicationDTO } from "@/lib/dto";
import { ACTIVE_STAGES } from "@/lib/stages";
import { FitBadge, StageBadge } from "./StageBadge";
import { cn } from "@/lib/utils";
import { isQuotaFailure } from "./usage";

export function ApplicationCard({
  app,
  onOpen,
  onRetry,
}: {
  app: ApplicationDTO;
  onOpen: () => void;
  onRetry: () => Promise<void>;
}) {
  const [retrying, setRetrying] = useState(false);
  const failed = app.stage === "FAILED";
  const active = ACTIVE_STAGES.includes(app.stage);
  const top = app.scoreBreakdown?.matchedSkills.slice(0, 3) ?? [];

  return (
    <div
      data-testid="application-card"
      data-stage={app.stage}
      className={cn(
        "rounded-lg border bg-white p-3 shadow-sm",
        failed ? "border-red-300" : "border-slate-200 hover:border-slate-300",
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        className="block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
      >
        <div className="flex items-start justify-between gap-2">
          <span className="truncate text-sm font-medium text-slate-900">{app.candidate.name}</span>
          <FitBadge score={app.fitScore} />
        </div>
        <div className="mt-1.5 flex items-center gap-1.5">
          <StageBadge stage={app.stage} />
          {active && <Loader2 size={12} className="animate-spin text-slate-400" aria-label="Processing" />}
        </div>
        {top.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {top.map((s) => (
              <span key={s} className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700">
                {s}
              </span>
            ))}
          </div>
        )}
      </button>
      {failed && (
        <div className="mt-2 rounded-md bg-red-50 p-2 text-xs text-red-800">
          <p className="flex items-start gap-1">
            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
            <span>{app.failureReason ?? "Processing failed"}</span>
          </p>
          {isQuotaFailure(app.failureReason) && (
            <p className="mt-1">
              <Link
                href="/dashboard/billing"
                className="font-medium underline underline-offset-2 hover:text-red-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-red-600"
              >
                Upgrade to Pro
              </Link>{" "}
              then retry.
            </p>
          )}
          <button
            type="button"
            disabled={retrying}
            onClick={async () => {
              setRetrying(true);
              try {
                await onRetry();
              } finally {
                setRetrying(false);
              }
            }}
            className="mt-1.5 inline-flex items-center gap-1 rounded border border-red-300 bg-white px-2 py-0.5 font-medium hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-red-600 disabled:opacity-50"
          >
            <RotateCw size={12} /> Retry
          </button>
        </div>
      )}
    </div>
  );
}
