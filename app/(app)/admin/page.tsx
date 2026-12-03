import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { Card } from "@/components/ui/card";
import { linkClass } from "@/components/ui/link-style";
import { Page } from "@/components/ui/page";
import { requireRole } from "@/lib/auth/guard";

export const metadata: Metadata = { title: "Practice", robots: { index: false } };

// Layer 3: the page checks the role itself. One card, one row per place, a thin line between.
async function AdminLinks() {
  await requireRole("owner");
  return (
    <Card className="p-0">
      <ul className="divide-y divide-border">
        {[
          ["/admin/users", "People"],
          ["/admin/invitations", "Invite an associate"],
          ["/admin/assignments", "Client assignments"],
          ["/admin/inference-endpoint", "Inference endpoint"],
        ].map(([href, label]) => (
          <li key={href} className="px-card py-1">
            <Link href={href} className={linkClass}>
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export default function AdminPage() {
  return (
    <Page title="Practice">
      <Suspense fallback={<p className="text-muted-foreground">Loading…</p>}>
        <AdminLinks />
      </Suspense>
    </Page>
  );
}
