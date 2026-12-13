"use client";
import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { Check, CheckCircle2, Loader2 } from "lucide-react";
import {
  PLAN_DEFAULTS,
  PRO_ORDER_DAYS,
  TOKENS_PER_RESUME_ESTIMATE,
  formatPaise,
  type BillingSummaryDto,
  type SubscribeResponseDto,
  type Tier,
} from "@/lib/plans";
import { ApiError, fetcher, send } from "./fetcher";
import { UsageMeter } from "./UsageMeter";
import { cn } from "@/lib/utils";
import {
  activationDone,
  daysLeft,
  daysLeftLabel,
  formatPeriodDate,
  formatTokens,
  planStatus,
  type ActivationBaseline,
  type Tone,
} from "./usage";

/* ---------- Razorpay checkout.js (minimal typing of the global it installs) ---------- */

const CHECKOUT_SRC = "https://checkout.razorpay.com/v1/checkout.js";

type RazorpaySubscriptionSuccess = {
  razorpay_payment_id: string;
  razorpay_subscription_id: string;
  razorpay_signature: string;
};
type RazorpayOrderSuccess = {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
};
type RazorpayFailure = { error?: { description?: string; reason?: string } };
type RazorpayCommonOptions<S> = {
  key: string;
  name: string;
  description: string;
  handler: (response: S) => void;
  modal?: { ondismiss?: () => void; escape?: boolean };
  theme?: { color?: string };
};
/** Razorpay Subscriptions checkout (auto-renew). */
type RazorpaySubscriptionOptions = RazorpayCommonOptions<RazorpaySubscriptionSuccess> & { subscription_id: string };
/** One-time Razorpay Order checkout. `amount` is in paise and must match the order. */
type RazorpayOrderOptions = RazorpayCommonOptions<RazorpayOrderSuccess> & {
  order_id: string;
  amount: number;
  currency: "INR";
};
type RazorpayOptions = RazorpaySubscriptionOptions | RazorpayOrderOptions;
interface RazorpayInstance {
  open(): void;
  on(event: "payment.failed", cb: (response: RazorpayFailure) => void): void;
}
type RazorpayConstructor = new (options: RazorpayOptions) => RazorpayInstance;

declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}

let checkoutScript: Promise<RazorpayConstructor> | null = null;

/** Injects checkout.js once per page load; a failed load can be retried. */
function loadCheckout(): Promise<RazorpayConstructor> {
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  if (!checkoutScript) {
    checkoutScript = new Promise<RazorpayConstructor>((resolve, reject) => {
      const fail = (el?: HTMLScriptElement) => {
        checkoutScript = null;
        el?.remove();
        reject(new Error("Could not load Razorpay checkout. Check your connection or ad blocker and try again."));
      };
      const s = document.createElement("script");
      s.src = CHECKOUT_SRC;
      s.async = true;
      s.onload = () => (window.Razorpay ? resolve(window.Razorpay) : fail(s));
      s.onerror = () => fail(s);
      document.head.appendChild(s);
    });
  }
  return checkoutScript;
}

/* ---------- styling helpers (match the existing slate/blue look) ---------- */

const card = "rounded-lg border border-slate-200 bg-white p-5";
const h2 = "text-sm font-semibold text-slate-900";
const muted = "text-sm text-slate-600";
const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600";
const primaryBtn = cn(
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50",
  focus,
);
const secondaryBtn = cn(
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50",
  focus,
);
const dangerBtn = cn(
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50",
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600",
);

const TONE_BADGE: Record<Tone, string> = {
  neutral: "bg-slate-200 text-slate-700",
  good: "bg-emerald-100 text-emerald-800",
  warn: "bg-amber-100 text-amber-900",
  bad: "bg-red-100 text-red-800",
};

function money(paise: number): string {
  return Number.isInteger(paise) ? formatPaise(paise) : "—";
}

function errText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

/* ---------- component ---------- */

type Notice = { tone: "info" | "ok" | "error"; text: string } | null;
type Busy = null | "subscribe" | "checkout" | "verify" | "cancel";

const POLL_MS = 3_000;
const POLL_FOR_MS = 30_000;

export function BillingPanel() {
  // Set after a verified payment; holds what the page showed before checkout so polling can tell when the
  // webhook has been applied (tier flipped, or for an order-mode extension, the end date moved later).
  const [baseline, setBaseline] = useState<ActivationBaseline | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  const { data, error, mutate } = useSWR<BillingSummaryDto>("/api/billing", fetcher, {
    refreshInterval: (latest) => (baseline && !timedOut && !activationDone(latest, baseline) ? POLL_MS : 0),
  });

  // Stop polling after 30 s; the webhook usually lands well before that.
  useEffect(() => {
    if (!baseline) return;
    const t = window.setTimeout(() => setTimedOut(true), POLL_FOR_MS);
    return () => window.clearTimeout(t);
  }, [baseline]);

  if (error && !data) {
    return (
      <p role="alert" className="text-sm text-red-700">
        {errText(error, "Failed to load billing")}
      </p>
    );
  }
  if (!data) return <BillingSkeleton />;

  return (
    <BillingInner
      data={data}
      revalidate={() => mutate()}
      baseline={baseline}
      timedOut={timedOut}
      onPaid={(base) => {
        setTimedOut(false);
        setBaseline(base);
        void mutate();
      }}
    />
  );
}

function BillingInner({
  data,
  revalidate,
  baseline,
  timedOut,
  onPaid,
}: {
  data: BillingSummaryDto;
  revalidate: () => Promise<unknown>;
  baseline: ActivationBaseline | null;
  timedOut: boolean;
  onPaid: (base: ActivationBaseline) => void;
}) {
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const paidRef = useRef(false);

  const isPro = data.tier === "PRO";
  const orderMode = data.billingMode === "order";
  const status = planStatus(data.tier, data.status, data.cancelAtPeriodEnd);
  const periodEnd = formatPeriodDate(data.periodEnd);
  const proPricePaise = isPro ? data.pricePaise : PLAN_DEFAULTS.PRO.pricePaise;
  const proPrice = money(proPricePaise);

  const activating = baseline !== null;
  const done = baseline !== null && activationDone(data, baseline);
  const waiting = activating && !done && !timedOut;
  // In order mode Pro users can buy again (it extends); otherwise only Free users can buy.
  const canBuy = data.razorpayConfigured && (orderMode || !isPro);

  // Activation banner state is derived, not stored, so it flips as soon as the webhook lands.
  const extending = baseline?.wasPro === true;
  const activation: Notice = !baseline
    ? null
    : done
      ? orderMode
        ? {
            tone: "ok",
            text: extending
              ? `Payment received. Pro now runs until ${periodEnd}.`
              : `Pro is active until ${periodEnd}. Your new token quota applies right away.`,
          }
        : { tone: "ok", text: "Pro is active. Your new token quota applies right away." }
      : timedOut
        ? {
            tone: "info",
            text: extending
              ? "Payment received, but the extra days are not showing yet. Razorpay can take a minute to confirm; refresh this page shortly. You will not be charged twice."
              : "Payment received, but Pro is not active yet. Razorpay can take a minute to confirm; refresh this page shortly. You will not be charged twice.",
          }
        : {
            tone: "info",
            text: extending ? `Payment received — adding ${PRO_ORDER_DAYS} days…` : "Payment received — activating Pro…",
          };

  async function buy() {
    setBusy("subscribe");
    setNotice(null);
    paidRef.current = false;
    const base: ActivationBaseline = { wasPro: isPro, periodEnd: data.periodEnd };
    try {
      const sub = await send<SubscribeResponseDto>("/api/billing/subscribe", "POST");
      const Razorpay = await loadCheckout();
      const common = {
        key: sub.keyId,
        name: "Recruiting Swarm",
        theme: { color: "#2563eb" },
        modal: {
          ondismiss: () => {
            if (paidRef.current) return;
            setBusy(null);
            setNotice({ tone: "info", text: "Checkout closed. You have not been charged." });
          },
        },
      };
      const rzp =
        sub.mode === "order"
          ? new Razorpay({
              ...common,
              order_id: sub.orderId,
              amount: sub.amountPaise,
              currency: sub.currency,
              description: `Pro · ${PRO_ORDER_DAYS} days`,
              handler: (res: RazorpayOrderSuccess) => {
                paidRef.current = true;
                void verify(
                  {
                    razorpay_order_id: res.razorpay_order_id,
                    razorpay_payment_id: res.razorpay_payment_id,
                    razorpay_signature: res.razorpay_signature,
                  },
                  base,
                );
              },
            })
          : new Razorpay({
              ...common,
              subscription_id: sub.subscriptionId,
              description: "Pro plan",
              handler: (res: RazorpaySubscriptionSuccess) => {
                paidRef.current = true;
                void verify(
                  {
                    razorpay_payment_id: res.razorpay_payment_id,
                    razorpay_subscription_id: res.razorpay_subscription_id,
                    razorpay_signature: res.razorpay_signature,
                  },
                  base,
                );
              },
            });
      rzp.on("payment.failed", (res) => {
        // Razorpay keeps its modal open so the user can retry with another method.
        const why = res.error?.description || res.error?.reason;
        setNotice({ tone: "error", text: `Payment failed${why ? `: ${why}` : ""}. You can try again or use another method.` });
      });
      setBusy("checkout");
      rzp.open();
    } catch (e) {
      setBusy(null);
      if (e instanceof ApiError && e.code === "CONFLICT") {
        setNotice({ tone: "info", text: "You are already on Pro." });
        void revalidate();
        return;
      }
      setNotice({ tone: "error", text: errText(e, "Could not start checkout") });
    }
  }

  async function verify(body: RazorpayOrderSuccess | RazorpaySubscriptionSuccess, base: ActivationBaseline) {
    setBusy("verify");
    setNotice(null);
    try {
      await send<{ verified: true }>("/api/billing/verify", "POST", body);
      onPaid(base);
    } catch (e) {
      setNotice({
        tone: "error",
        text: `${errText(e, "We could not verify the payment")}. If you were charged, Pro ${
          base.wasPro ? "is extended" : "activates"
        } automatically once Razorpay confirms it.`,
      });
      void revalidate();
    } finally {
      setBusy(null);
    }
  }

  async function confirmCancel() {
    setBusy("cancel");
    try {
      await send("/api/billing/cancel", "POST");
      await revalidate();
      dialogRef.current?.close();
      setNotice({ tone: "ok", text: `Subscription cancelled. You keep Pro until ${periodEnd}.` });
    } catch (e) {
      dialogRef.current?.close();
      setNotice({ tone: "error", text: errText(e, "Could not cancel the subscription") });
    } finally {
      setBusy(null);
    }
  }

  /** Label for the buy button: progress text while busy, `idle` otherwise. */
  function buyLabel(idle: string): string {
    if (busy === "subscribe") return "Opening checkout…";
    if (busy === "checkout") return "Checkout open…";
    if (busy === "verify") return "Verifying payment…";
    return idle;
  }
  const buyDisabled = !canBuy || busy !== null || waiting;
  const buySpinner = busy === "subscribe" || busy === "verify";
  const notConfigured = (
    <p id="upgrade-why" className="mt-2 text-xs text-slate-600">
      Payments are not set up on this deployment (Razorpay keys are missing), so upgrading is unavailable.
    </p>
  );
  const describedBy = (...ids: (string | false)[]) => ids.filter(Boolean).join(" ") || undefined;

  const shown = activation ?? notice;
  const left = daysLeft(data.periodEnd);

  return (
    <div className="max-w-3xl space-y-5">
      <div aria-live="polite" role="status" className="empty:hidden">
        {shown && (
          <p
            className={cn(
              "flex items-start gap-2 rounded-md border p-3 text-sm",
              shown.tone === "ok" && "border-emerald-200 bg-emerald-50 text-emerald-800",
              shown.tone === "info" && "border-blue-200 bg-blue-50 text-blue-900",
              shown.tone === "error" && "border-red-200 bg-red-50 text-red-800",
            )}
          >
            {waiting && <Loader2 size={16} aria-hidden className="mt-0.5 shrink-0 animate-spin" />}
            {shown.tone === "ok" && <CheckCircle2 size={16} aria-hidden className="mt-0.5 shrink-0" />}
            <span>{shown.text}</span>
          </p>
        )}
      </div>

      {/* Current plan + usage */}
      <section aria-labelledby="plan-h" className={card} data-testid="current-plan">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="plan-h" className={h2}>
              Current plan
            </h2>
            <p className="mt-1 text-2xl font-semibold text-slate-900">
              {data.planName}{" "}
              <span className="text-base font-normal text-slate-600">
                {orderMode && isPro ? `${money(data.pricePaise)} / ${PRO_ORDER_DAYS} days` : `${money(data.pricePaise)} / month`}
              </span>
            </p>
          </div>
          <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", TONE_BADGE[status.tone])} data-testid="plan-status">
            {status.label}
          </span>
        </div>

        <p className={cn("mt-2", muted)} data-testid="plan-period">
          {orderMode && isPro && (
            <>
              Pro until {periodEnd} ({daysLeftLabel(left)}). Usage resets then.
            </>
          )}
          {!orderMode && isPro && !data.cancelAtPeriodEnd && <>Renews on {periodEnd}. Usage resets then.</>}
          {!orderMode && isPro && data.cancelAtPeriodEnd && <>Usage resets on {periodEnd}.</>}
          {!isPro && <>Usage resets on {periodEnd}.</>}
        </p>
        {!orderMode && isPro && data.cancelAtPeriodEnd && (
          <p className="mt-2 rounded-md bg-amber-50 p-2 text-sm text-amber-900">
            Cancels at period end. You keep Pro until {periodEnd}, then move to Free (
            {formatTokens(PLAN_DEFAULTS.FREE.monthlyTokenQuota)} tokens a month).
          </p>
        )}
        {!isPro && (data.status === "HALTED" || data.status === "PAUSED") && (
          <p className="mt-2 rounded-md bg-red-50 p-2 text-sm text-red-800">
            Your Pro subscription is {data.status === "HALTED" ? "halted after failed payments" : "paused"}. Free limits apply
            until it is active again.
          </p>
        )}

        <div className="mt-4">
          <UsageMeter used={data.tokensUsed} quota={data.tokenQuota} resetsAt={data.periodEnd} />
        </div>

        {orderMode && isPro && (
          <div className="mt-4 border-t border-slate-200 pt-4">
            <p id="extend-note" className={muted}>
              Pro does not renew automatically. On {periodEnd} you move back to Free (
              {formatTokens(PLAN_DEFAULTS.FREE.monthlyTokenQuota)} tokens a month). Buying more days adds them to that
              end date.
            </p>
            <button
              type="button"
              className={cn(primaryBtn, "mt-3 w-full sm:w-auto")}
              onClick={buy}
              disabled={buyDisabled}
              aria-describedby={describedBy("extend-note", !data.razorpayConfigured && "upgrade-why")}
              data-testid="extend-button"
            >
              {buySpinner && <Loader2 size={16} aria-hidden className="animate-spin" />}
              {buyLabel(`Add ${PRO_ORDER_DAYS} days · ${proPrice}`)}
            </button>
            {!data.razorpayConfigured && notConfigured}
          </div>
        )}

        {!orderMode && isPro && !data.cancelAtPeriodEnd && (
          <div className="mt-4 border-t border-slate-200 pt-4">
            <button type="button" className={secondaryBtn} onClick={() => dialogRef.current?.showModal()} disabled={busy !== null}>
              Cancel subscription
            </button>
          </div>
        )}
      </section>

      {/* Free vs Pro */}
      <section aria-labelledby="compare-h">
        <h2 id="compare-h" className={cn(h2, "mb-2")}>
          Plans
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <PlanCard tier="FREE" current={!isPro} orderMode={orderMode} />
          <PlanCard tier="PRO" current={isPro} orderMode={orderMode}>
            {!isPro && (
              <div className="mt-4">
                <button
                  type="button"
                  className={cn(primaryBtn, "w-full")}
                  onClick={buy}
                  disabled={buyDisabled}
                  aria-describedby={describedBy(orderMode && "upgrade-note", !data.razorpayConfigured && "upgrade-why")}
                  data-testid="upgrade-button"
                >
                  {buySpinner && <Loader2 size={16} aria-hidden className="animate-spin" />}
                  {buyLabel(
                    orderMode
                      ? `Get Pro · ${proPrice} for ${PRO_ORDER_DAYS} days`
                      : `Upgrade to Pro · ${money(PLAN_DEFAULTS.PRO.pricePaise)}/mo`,
                  )}
                </button>
                {orderMode && (
                  <p id="upgrade-note" className="mt-2 text-xs text-slate-600">
                    One payment. Pro does not renew automatically; after {PRO_ORDER_DAYS} days you move back to Free.
                  </p>
                )}
                {!data.razorpayConfigured && notConfigured}
              </div>
            )}
          </PlanCard>
        </div>
      </section>

      {/* Payments */}
      <section aria-labelledby="payments-h" className={card}>
        <h2 id="payments-h" className={h2}>
          Recent payments
        </h2>
        {data.payments.length === 0 ? (
          <p className={cn("mt-2", muted)}>No payments yet.</p>
        ) : (
          <ul className="mt-2 divide-y divide-slate-200" data-testid="payments">
            {data.payments.map((p) => (
              <li
                key={p.id}
                className="grid grid-cols-[1fr_auto_5.5rem] items-center gap-x-3 gap-y-1 py-2 text-sm sm:grid-cols-[9rem_6rem_5.5rem_1fr]"
              >
                <span className="text-slate-800">{formatPeriodDate(p.createdAt)}</span>
                <span className="text-right font-medium tabular-nums text-slate-900">{money(p.amountPaise)}</span>
                <span
                  className={cn(
                    "justify-self-start rounded-full px-2 py-0.5 text-xs font-medium",
                    TONE_BADGE[p.status === "captured" ? "good" : p.status === "failed" ? "bad" : "neutral"],
                  )}
                >
                  {p.status}
                </span>
                <span className="col-span-3 truncate font-mono text-xs text-slate-500 sm:col-span-1 sm:text-right">{p.id}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {!orderMode && (
        <dialog
          ref={dialogRef}
          aria-labelledby="cancel-h"
          aria-describedby="cancel-desc"
          onCancel={(e) => {
            if (busy === "cancel") e.preventDefault();
          }}
          className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border border-slate-200 bg-white p-5 text-slate-900 shadow-xl backdrop:bg-slate-900/50"
        >
          <h2 id="cancel-h" className="text-base font-semibold">
            Cancel Pro?
          </h2>
          <p id="cancel-desc" className={cn("mt-2", muted)}>
            You keep Pro until {periodEnd}. After that you move to Free with{" "}
            {formatTokens(PLAN_DEFAULTS.FREE.monthlyTokenQuota)} tokens a month. You will not be charged again.
          </p>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" autoFocus className={secondaryBtn} onClick={() => dialogRef.current?.close()} disabled={busy === "cancel"}>
              Keep Pro
            </button>
            <button type="button" className={dangerBtn} onClick={confirmCancel} disabled={busy === "cancel"} data-testid="confirm-cancel">
              {busy === "cancel" && <Loader2 size={16} aria-hidden className="animate-spin" />}
              {busy === "cancel" ? "Cancelling…" : "Cancel subscription"}
            </button>
          </div>
        </dialog>
      )}
    </div>
  );
}

function PlanCard({
  tier,
  current,
  orderMode,
  children,
}: {
  tier: Tier;
  current: boolean;
  orderMode: boolean;
  children?: React.ReactNode;
}) {
  const p = PLAN_DEFAULTS[tier];
  const resumes = Math.floor(p.monthlyTokenQuota / TOKENS_PER_RESUME_ESTIMATE);
  const proOrder = tier === "PRO" && orderMode;
  return (
    <div
      className={cn(card, "flex flex-col", current && "border-blue-600 ring-1 ring-blue-600")}
      data-testid={`plan-${tier.toLowerCase()}`}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-base font-semibold text-slate-900">{p.name}</h3>
        {current && (
          <span className="rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-800">
            Current plan
          </span>
        )}
      </div>
      <p className="mt-1 text-xl font-semibold text-slate-900">
        {p.pricePaise === 0 ? "₹0" : money(p.pricePaise)}
        <span className="text-sm font-normal text-slate-600">{proOrder ? ` / ${PRO_ORDER_DAYS} days` : " / month"}</span>
      </p>
      <ul className="mt-3 space-y-1.5 text-sm text-slate-700">
        <li className="flex gap-2">
          <Check size={16} aria-hidden className="mt-0.5 shrink-0 text-emerald-600" />
          {formatTokens(p.monthlyTokenQuota)} Claude tokens a month
        </li>
        <li className="flex gap-2">
          <Check size={16} aria-hidden className="mt-0.5 shrink-0 text-emerald-600" />
          About {formatTokens(resumes)} resumes parsed and drafted
        </li>
        <li className="flex gap-2">
          <Check size={16} aria-hidden className="mt-0.5 shrink-0 text-emerald-600" />
          {tier === "FREE"
            ? "No card needed"
            : proOrder
              ? `One payment, ${PRO_ORDER_DAYS} days, no auto-renew`
              : "Billed monthly via Razorpay, cancel any time"}
        </li>
      </ul>
      <div className="mt-auto">{children}</div>
    </div>
  );
}

function BillingSkeleton() {
  return (
    <div className="max-w-3xl space-y-5" aria-busy="true">
      <p className="sr-only" role="status">
        Loading billing…
      </p>
      <div className={cn(card, "h-56 animate-pulse")} />
      <div className="grid gap-4 sm:grid-cols-2">
        <div className={cn(card, "h-48 animate-pulse")} />
        <div className={cn(card, "h-48 animate-pulse")} />
      </div>
      <div className={cn(card, "h-24 animate-pulse")} />
    </div>
  );
}
