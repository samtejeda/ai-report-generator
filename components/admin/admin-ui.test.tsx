import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {}, push: () => {} }) }));

import { AssignClientForm } from "@/components/admin/assign-client-form";
import { ChangeRoleForm } from "@/components/admin/change-role-form";
import { InferenceEndpointForm } from "@/components/admin/inference-endpoint-form";
import { InvitationRow } from "@/components/admin/invitation-row";
import { InviteForm } from "@/components/admin/invite-form";
import { UserRow } from "@/components/admin/user-row";
import { invitationStatusTone } from "@/lib/admin/invitation-tone";
import type { SessionContext } from "@/lib/auth/session";
import type { InvitationView } from "@/lib/db/invitation-admin";
import type { UserView } from "@/lib/db/user-admin";

// No browser here: the owner's screens rendered to markup in the state a person first sees them. What the
// buttons do (and the questions they ask, section K of docs/MANUAL-TEST.md) is unchanged.
const RAW = /#[0-9a-f]{3,8}\b|\b(zinc|red|gray|slate|neutral|amber)-\d{2,3}\b|dark:|outline-none|black\//;
const owner = { userId: "o1", organizationId: "org", role: "owner" } as SessionContext;
const person = (over: Partial<UserView> = {}) => ({ id: "u1", email: "synthetic@example.test", displayName: "Synthetic Associate", role: "associate", active: true, mfaEnabled: true, ...over }) as UserView;

const labelsBound = (html: string) => {
  const controls = [...html.matchAll(/<(?:input|select)[^>]*>/g)].map((m) => m[0]);
  expect(controls.length).toBeGreaterThan(0);
  for (const c of controls) {
    const id = c.match(/\sid="([^"]+)"/)?.[1];
    const named = c.includes("aria-label=");
    expect(Boolean(id) || named, c).toBe(true);
    if (id && !named) expect(html, `a label for ${id}`).toMatch(new RegExp(`<label[^>]*for="${id}"`));
  }
};

describe("a person on the people screen", () => {
  const html = renderToStaticMarkup(<UserRow actor={owner} user={person()} />);
  it("is a card with the name, four labelled facts and the actions under a thin line", () => {
    expect(html).toMatch(/^<li><div[^>]*bg-card/);
    expect(html).toContain("Synthetic Associate");
    for (const label of ["Email:", "Role:", "Status:", "Authenticator:"]) expect(html).toContain(`>${label}</dt>`);
    expect(html).toContain("synthetic@example.test");
    expect(html).toMatch(/<div[^>]*border-t[^>]*>/);
  });
  it("shows each action as a labelled button; Deactivate is the destructive one, Change role and Reset are quiet", () => {
    expect(html).toMatch(/<button[^>]*border-destructive[^>]*>Deactivate</);
    expect(html).toMatch(/<button[^>]*border-input[^>]*>Reset authenticator</);
    expect(html).toMatch(/<button[^>]*border-input[^>]*>Change role</);
    expect(html).not.toContain("bg-primary");
    labelsBound(html);
  });
  it("shows Deactivated as a chip with the word, and nothing odd for yourself", () => {
    const off = renderToStaticMarkup(<UserRow actor={owner} user={person({ active: false })} />);
    expect(off).toMatch(/<span[^>]*border-warn-line[^>]*>Deactivated<\/span>/);
    expect(renderToStaticMarkup(<UserRow actor={owner} user={person({ id: "o1", role: "owner" })} />)).toContain("(you)");
  });
  it("uses tokens only", () => {
    expect(html).not.toMatch(RAW);
  });
});

describe("an invitation", () => {
  const inv = (status: InvitationView["status"]) => ({ id: "i1", email: "invitee@example.test", status, createdAt: "2026-12-01T10:00:00.000Z", expiresAt: "2026-12-08T10:00:00.000Z" }) as InvitationView;
  it("is a card with the address, a status chip with its word and quiet Resend, destructive Revoke", () => {
    const html = renderToStaticMarkup(<InvitationRow invitation={inv("pending")} />);
    expect(html).toContain("invitee@example.test");
    expect(html).toMatch(/<span[^>]*>Pending<\/span>|<span[^>]*>pending<\/span>/i);
    expect(html).toMatch(/<button[^>]*border-input[^>]*>Resend</);
    expect(html).toMatch(/<button[^>]*border-destructive[^>]*>Revoke</);
    expect(html).toContain("Expires:");
    expect(html).not.toMatch(RAW);
  });
  it("shows no actions for an accepted one", () => {
    const html = renderToStaticMarkup(<InvitationRow invitation={inv("accepted")} />);
    expect(html).not.toContain("<button");
  });
  it("tones: accepted accent, expired amber, others neutral", () => {
    expect(invitationStatusTone("accepted")).toBe("accent");
    expect(invitationStatusTone("expired")).toBe("warn");
    expect(invitationStatusTone("pending")).toBe("neutral");
    expect(invitationStatusTone("revoked")).toBe("neutral");
  });
});

describe("the forms", () => {
  it("invite: one labelled box with its help bound to it, one main button", () => {
    const html = renderToStaticMarkup(<InviteForm />);
    labelsBound(html);
    const id = html.match(/<input[^>]*\sid="([^"]+)"/)?.[1];
    expect(html).toMatch(new RegExp(`aria-describedby="${id}-help"`));
    expect(html).toContain("They join as an associate and see no client until you assign one.");
    expect([...html.matchAll(/<button[^>]*bg-primary[^>]*>/g)]).toHaveLength(1);
    expect(html).not.toMatch(RAW);
  });
  it("inference endpoint: the format help is bound to the box; Clear is quiet and disabled with nothing set", () => {
    const html = renderToStaticMarkup(<InferenceEndpointForm current={null} />);
    labelsBound(html);
    expect(html).toContain("Format: https://");
    const clear = html.match(/<button[^>]*>Clear</)?.[0] ?? "";
    expect(clear).toContain("border-input");
    expect(clear).toContain("disabled");
    expect(html).not.toMatch(RAW);
  });
  it("assign: both lists labelled, one main Assign button", () => {
    const html = renderToStaticMarkup(<AssignClientForm people={[{ id: "u1", label: "Synthetic Associate (associate)" }]} clients={[{ id: "c1", label: "Synthetic Client" }]} />);
    labelsBound(html);
    expect(html.match(/<select/g)).toHaveLength(2);
    expect([...html.matchAll(/<button[^>]*bg-primary[^>]*>/g)]).toHaveLength(1);
    expect(html).not.toMatch(RAW);
  });
  it("change role: the list has an accessible name and the button is quiet", () => {
    const html = renderToStaticMarkup(<ChangeRoleForm userId="u1" name="Synthetic Associate" currentRole="associate" roles={["owner", "admin", "associate"]} />);
    expect(html).toContain('aria-label="Role for Synthetic Associate"');
    expect(html).toMatch(/<button[^>]*border-input[^>]*>Change role</);
    expect(html).not.toMatch(RAW);
  });
});
