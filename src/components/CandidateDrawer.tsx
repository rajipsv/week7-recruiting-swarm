"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Copy, ExternalLink, Video, X } from "lucide-react";
import type { ApplicationDTO } from "@/lib/dto";
import type { ApprovalDecision } from "@/lib/types";
import { cn } from "@/lib/utils";
import { EmailPreview } from "./EmailPreview";
import { ParseSwimlane } from "./ParseSwimlane";
import { ScoreBreakdown } from "./ScoreBreakdown";
import { FitBadge, StageBadge } from "./StageBadge";
import { isQuotaFailure } from "./usage";

const TABS = [
  { key: "overview", label: "Overview" },
  { key: "reasoning", label: "Parser reasoning" },
] as const;

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "-");

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-slate-200 py-4">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
      {children}
    </section>
  );
}

export function CandidateDrawer({
  app,
  onClose,
  onDecide,
  onAttendance,
}: {
  app: ApplicationDTO;
  onClose: () => void;
  onDecide: (decision: ApprovalDecision) => Promise<void>;
  onAttendance: (attended: boolean) => Promise<void>;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("overview");
  const [copied, setCopied] = useState(false);
  const [attBusy, setAttBusy] = useState(false);
  const [attError, setAttError] = useState<string | null>(null);

  // Focus trap-lite: focus the panel on open, Esc closes, Tab cycles inside, focus returns on close.
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key !== "Tab" || !panelRef.current) return;
      const f = panelRef.current.querySelectorAll<HTMLElement>(
        'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select,[tabindex]:not([tabindex="-1"])',
      );
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, [onClose]);

  const c = app.candidate;
  const invite = app.emails.find((e) => e.kind === "INVITE");
  const iv = app.interview;

  async function attend(v: boolean) {
    setAttBusy(true);
    setAttError(null);
    try {
      await onAttendance(v);
    } catch (e) {
      setAttError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setAttBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-40">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        data-testid="drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`Candidate ${c.name}`}
        tabIndex={-1}
        className={cn(
          "absolute inset-y-0 right-0 w-full overflow-y-auto bg-white p-5 shadow-xl outline-none",
          tab === "reasoning" ? "max-w-6xl" : "max-w-xl",
        )}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">{c.name}</h2>
            <p className="text-sm text-slate-600">
              {[c.email, c.phone, c.location].filter(Boolean).join(" · ") || "No contact details parsed yet"}
            </p>
            <div className="mt-2 flex items-center gap-2">
              <StageBadge stage={app.stage} />
              <FitBadge score={app.fitScore} />
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            <X size={18} />
          </button>
        </div>

        {app.stage === "FAILED" && (
          <p className="mt-3 rounded-md bg-red-50 p-2 text-sm text-red-800">
            {app.failureReason ?? "Processing failed"}
            {isQuotaFailure(app.failureReason) && (
              <>
                {app.failureReason?.endsWith(".") ? " " : ". "}
                <Link
                  href="/dashboard/billing"
                  className="font-medium underline underline-offset-2 hover:text-red-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-red-600"
                >
                  Upgrade to Pro
                </Link>
                , then use Retry on the card to resume.
              </>
            )}
          </p>
        )}
        {app.stage === "REJECTED" && app.rejectionReason && (
          <p className="mt-3 rounded-md bg-slate-100 p-2 text-sm text-slate-700">Rejected: {app.rejectionReason}</p>
        )}

        <div className="mt-4 flex gap-4 border-b border-slate-200">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              data-testid={`drawer-tab-${t.key}`}
              aria-pressed={tab === t.key}
              onClick={() => setTab(t.key)}
              className={cn(
                "-mb-px border-b-2 px-1 pb-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-blue-600",
                tab === t.key ? "border-blue-600 text-blue-700" : "border-transparent text-slate-600 hover:text-slate-900",
              )}
            >
              {t.label}
            </button>
          ))}
        </div>

        {tab === "reasoning" && (
          <div className="py-4">
            <ParseSwimlane app={app} />
          </div>
        )}

        {/* Hidden rather than unmounted, so switching tabs keeps unsaved edits to the invite email. */}
        <div hidden={tab !== "overview"} className="[&>section:first-child]:border-t-0">
          <Section title="Profile">
            {c.summary && <p className="text-sm text-slate-800">{c.summary}</p>}
            {c.yearsExperience != null && (
              <p className="mt-1 text-xs text-slate-600">{c.yearsExperience} years of experience</p>
            )}
            {c.skills.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {c.skills.map((s) => (
                  <span key={s} className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700">
                    {s}
                  </span>
                ))}
              </div>
            )}
            {c.experience.length > 0 && (
              <ul className="mt-3 space-y-2">
                {c.experience.map((x, i) => (
                  <li key={i} className="text-sm">
                    <span className="font-medium">{x.title}</span> at {x.company}
                    <span className="text-xs text-slate-500">
                      {" "}
                      ({x.startDate ?? "?"} – {x.endDate ?? "present"})
                    </span>
                    {x.highlights.length > 0 && (
                      <ul className="ml-4 list-disc text-xs text-slate-600">
                        {x.highlights.map((h, j) => (
                          <li key={j}>{h}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {c.education.length > 0 && (
              <ul className="mt-3 space-y-1 text-sm">
                {c.education.map((e, i) => (
                  <li key={i}>
                    {[e.degree, e.field].filter(Boolean).join(", ")} {e.institution}
                    <span className="text-xs text-slate-500"> {e.endYear ?? ""}</span>
                  </li>
                ))}
              </ul>
            )}
            <a
              href={c.resumeUrl}
              target="_blank"
              rel="noreferrer"
              className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-blue-600"
            >
              <ExternalLink size={14} /> Open resume PDF
            </a>
          </Section>

          {app.scoreBreakdown && (
            <Section title="Fit score">
              <ScoreBreakdown breakdown={app.scoreBreakdown} />
            </Section>
          )}

          {app.stage === "DRAFTED" && invite && (
            <Section title="Invite email (awaiting approval)">
              <EmailPreview key={invite.id} email={invite} onDecide={onDecide} />
            </Section>
          )}

          {app.emails.length > 0 && app.stage !== "DRAFTED" && (
            <Section title="Emails">
              <ul className="divide-y divide-slate-100 text-sm">
                {app.emails.map((e) => (
                  <li key={e.id} className="flex items-center justify-between py-1.5">
                    <span>
                      <span className="font-medium">{e.kind.replace("_", " ").toLowerCase()}</span>{" "}
                      <span className="text-slate-600">{e.subject}</span>
                    </span>
                    <span className="text-xs text-slate-500">
                      {e.status.toLowerCase()} · {fmt(e.sentAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          {iv && (
            <Section title="Interview">
              <div className="space-y-2 text-sm">
                <p>
                  Status: <span className="font-medium">{iv.status.toLowerCase()}</span>
                </p>
                {iv.startsAt ? (
                  <p>
                    Booked: <span className="font-medium">{fmt(iv.startsAt)}</span>
                  </p>
                ) : (
                  iv.offeredSlots.length > 0 && (
                    <div>
                      <p>Offered slots:</p>
                      <ul className="ml-4 list-disc text-slate-700">
                        {iv.offeredSlots.map((s) => (
                          <li key={s.start}>{fmt(s.start)}</li>
                        ))}
                      </ul>
                    </div>
                  )
                )}
                {iv.meetUrl && (
                  <a
                    href={iv.meetUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                  >
                    <Video size={14} /> Join Google Meet
                  </a>
                )}
                <div className="flex items-center gap-2">
                  <code className="truncate rounded bg-slate-100 px-1.5 py-0.5 text-xs">{iv.bookingUrl}</code>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(iv.bookingUrl);
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      } catch {
                        /* clipboard unavailable */
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-blue-600"
                  >
                    <Copy size={12} /> {copied ? "Copied" : "Copy booking link"}
                  </button>
                </div>
                {app.stage === "SCHEDULED" && (
                  <div className="flex gap-2 pt-1">
                    <button
                      type="button"
                      data-testid="mark-attended"
                      disabled={attBusy}
                      onClick={() => attend(true)}
                      className="rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 disabled:opacity-50"
                    >
                      Mark attended
                    </button>
                    <button
                      type="button"
                      data-testid="mark-no-show"
                      disabled={attBusy}
                      onClick={() => attend(false)}
                      className="rounded-md border border-orange-300 bg-white px-3 py-1.5 text-sm font-medium text-orange-900 hover:bg-orange-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-600 disabled:opacity-50"
                    >
                      No-show
                    </button>
                  </div>
                )}
                {attError && (
                  <p role="alert" className="text-sm text-red-700">
                    {attError}
                  </p>
                )}
              </div>
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}
