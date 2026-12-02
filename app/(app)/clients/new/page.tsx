import type { Metadata } from "next";
import { Suspense } from "react";
import { ClientForm } from "@/components/clients/client-form";
import { Card } from "@/components/ui/card";
import { Page } from "@/components/ui/page";
import { requireRole } from "@/lib/auth/guard";

export const metadata: Metadata = { title: "New client", robots: { index: false } };

// Owner or associate only (an admin gets the 404 page). The page re-checks the role itself.
async function NewClient() {
  await requireRole("owner", "associate");
  return (
    <Card>
      <ClientForm />
    </Card>
  );
}

export default function NewClientPage() {
  return (
    <Page title="New client" back={{ href: "/clients", label: "Back to clients" }}>
      <Suspense fallback={<p className="text-muted-foreground">Loading…</p>}>
        <NewClient />
      </Suspense>
    </Page>
  );
}
