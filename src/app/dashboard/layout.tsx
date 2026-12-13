import Link from "next/link";
import { UserButton } from "@clerk/nextjs";
import { UsageChip } from "@/components/UsageChip";

const bypass = process.env.NEXT_PUBLIC_E2E_BYPASS === "1" || !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;

const linkClass =
  "rounded-md px-2 py-1 text-sm font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-blue-600 sm:px-2.5";

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white">
        <nav aria-label="Main" className="mx-auto flex h-12 max-w-7xl items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-1 sm:gap-4">
            {/* Hidden below 640 px so the nav, usage chip and avatar fit at 360 px; "Jobs" links to the same page. */}
            <Link href="/dashboard" className="hidden text-sm font-semibold text-slate-900 sm:inline">
              Recruiting Swarm
            </Link>
            <Link href="/dashboard" className={linkClass}>
              Jobs
            </Link>
            <Link href="/dashboard/settings" className={linkClass}>
              Settings
            </Link>
            <Link href="/dashboard/billing" className={linkClass}>
              Billing
            </Link>
          </div>
          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            <UsageChip />
            {!bypass && <UserButton />}
          </div>
        </nav>
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6">{children}</main>
    </div>
  );
}
