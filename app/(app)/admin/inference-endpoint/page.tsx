import type { Metadata } from "next";
import { Suspense } from "react";
import { InferenceEndpointForm } from "@/components/admin/inference-endpoint-form";
import { Card } from "@/components/ui/card";
import { Page } from "@/components/ui/page";
import { requireRole } from "@/lib/auth/guard";
import { tenantDb } from "@/lib/db/tenant";

export const metadata: Metadata = { title: "Inference endpoint", robots: { index: false } };

// Layer 3: the page checks the role itself, then reads this practice's own row (the organization
// comes from the session, never from the address bar).
async function EndpointSetting() {
  const session = await requireRole("owner");
  const org = await tenantDb({ organizationId: session.organizationId }).organization();
  const current = org?.inferenceEndpoint ?? null;
  return (
    <Card className="flex flex-col gap-4">
      <p>
        Current: <span className="break-all font-mono">{current ?? "none set"}</span>
      </p>
      <InferenceEndpointForm current={current} />
      <p className="text-sm text-muted-foreground">Saving or clearing needs a sign-in from the last few minutes; if it is older you will be asked to sign in again.</p>
    </Card>
  );
}

export default function InferenceEndpointPage() {
  return (
    <Page title="Inference endpoint" back={{ href: "/admin", label: "Back to practice" }}>
      <Suspense fallback={<p className="text-muted-foreground">Loading…</p>}>
        <EndpointSetting />
      </Suspense>
    </Page>
  );
}
