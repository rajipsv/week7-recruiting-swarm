import type { Metadata } from "next";
import { BillingPanel } from "@/components/BillingPanel";

export const metadata: Metadata = { title: "Billing" };

export default function BillingPage() {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Billing</h1>
        <p className="mt-1 text-sm text-slate-600">Your plan, this month&apos;s Claude token usage and payments.</p>
      </div>
      <BillingPanel />
    </div>
  );
}
