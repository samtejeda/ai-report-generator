import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CONFIRM } from "@/lib/ui/confirm-messages";

// The sentences the browser's own box showed before the shared dialog, copied from the code as it
// was. A restyle never rewords: heading + body must still read exactly like this.
const ORIGINAL = {
  deleteClient: "Delete this client? It will disappear for everyone in the practice.",
  deactivateUser: "Deactivate this person? They are signed out and cannot sign in until you reactivate them.",
  resetMfa: "Reset this person's authenticator? They are signed out everywhere and must set up a new phone at their next sign-in. Their password does not change.",
  revokeInvitation: "Revoke this invitation? Its link stops working at once.",
  endAssignment: "End this assignment? The person loses access to this client on their next request.",
  makeOwner: "Make this person an owner? Owners can do everything in the practice.",
  removeOwner: "Remove this person's owner access?",
  finalizeReport: "Finalize this report? It cannot be edited afterwards.",
  clearEndpoint: "Clear the inference endpoint for this practice?",
} as const;

describe("the nine confirmation questions", () => {
  it("keep their sentences word for word", () => {
    for (const [key, original] of Object.entries(ORIGINAL)) {
      const c: { heading: string; body?: string } = CONFIRM[key as keyof typeof CONFIRM];
      expect([c.heading, c.body].filter(Boolean).join(" "), key).toBe(original);
      expect(c.heading.endsWith("?"), `${key} heading is the question`).toBe(true);
    }
    expect(Object.keys(CONFIRM).sort()).toEqual(Object.keys(ORIGINAL).sort());
  });

  it("each has a confirm word and Cancel, and the two differ", () => {
    for (const [key, c] of Object.entries(CONFIRM)) {
      expect(c.confirm.length, key).toBeGreaterThan(0);
      expect(c.cancel, key).toBe("Cancel");
      expect(c.confirm, key).not.toBe(c.cancel);
    }
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [full] : [];
  });
}

const code = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("no browser confirm box is left", () => {
  const files = ["app", "components", "lib"].flatMap((d) => sourceFiles(d));

  it("finds the files it is meant to scan", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("calls window.confirm, window.alert and window.prompt nowhere", () => {
    const offenders = files.filter((f) => /(\bwindow\.|(?<![.\w]))(confirm|alert|prompt)\s*\(/.test(code(f)));
    expect(offenders).toEqual([]);
  });

  it("uses each of the nine questions in exactly the place that asks it", () => {
    const use = (key: string) => files.filter((f) => code(f).includes(`CONFIRM.${key}`));
    expect(use("deleteClient")).toEqual(["components/clients/delete-client-button.tsx"]);
    expect(use("deactivateUser")).toEqual(["components/admin/user-active-button.tsx"]);
    expect(use("resetMfa")).toEqual(["components/admin/reset-mfa-button.tsx"]);
    expect(use("revokeInvitation")).toEqual(["components/admin/invitation-actions.tsx"]);
    expect(use("endAssignment")).toEqual(["components/admin/end-assignment-button.tsx"]);
    expect(use("makeOwner")).toEqual(["components/admin/change-role-form.tsx"]);
    expect(use("removeOwner")).toEqual(["components/admin/change-role-form.tsx"]);
    expect(use("finalizeReport")).toEqual(["components/reports/finalize-button.tsx"]);
    expect(use("clearEndpoint")).toEqual(["components/admin/inference-endpoint-form.tsx"]);
  });
});
