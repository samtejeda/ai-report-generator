import { GuardedLink } from "@/components/unsaved/guarded-link";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { UnsavedGuard } from "@/components/unsaved/unsaved-guard";
import { Suspense, type ReactNode } from "react";
import { requireSession } from "@/lib/auth/server";
import { canReachClinicalContent } from "@/lib/auth/permissions";

// Layer 2 of the authorization chain: everything under (app) needs a session. A layout is not
// re-run on every client-side navigation, so it is never the only check: each page and route
// handler under here calls requireSession / requireRole itself. The nav hides links the role
// cannot use, for convenience only; the server refuses them anyway.
async function SignedIn({ children }: { children: ReactNode }) {
  const { role } = await requireSession();
  return (
    <>
      <nav className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-card px-4 py-2">
        {canReachClinicalContent(role) ? <GuardedLink href="/clients">Clients</GuardedLink> : null}
        {role === "owner" ? <GuardedLink href="/admin">Practice</GuardedLink> : null}
        <GuardedLink href="/account">Account</GuardedLink>
        <div className="ml-auto">
          <ThemeToggle />
        </div>
      </nav>
      <UnsavedGuard />
      {children}
    </>
  );
}

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<p className="p-3 text-sm">Loading…</p>}>
      <SignedIn>{children}</SignedIn>
    </Suspense>
  );
}
