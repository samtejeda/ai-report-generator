import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {}, push: () => {} }) }));

import { BackupCodes } from "./backup-codes";
import { ChangePasswordForm } from "./change-password-form";
import { SignOutButton } from "./sign-out-button";

// No browser here: the account page's sections are rendered to markup in the state a person first
// sees them. What they do (sending, errors, the codes list) is unchanged and is on the click-through.
describe("the account page sections", () => {
  const password = renderToStaticMarkup(<ChangePasswordForm />);
  const codes = renderToStaticMarkup(<BackupCodes />);
  const signOut = renderToStaticMarkup(<SignOutButton />);

  it("change password: a section heading, three labelled password boxes, a checked and labelled checkbox, one main submit", () => {
    expect(password).toMatch(/<h2[^>]*class="[^"]*\btext-xl\b[^"]*">Change password<\/h2>/);
    const inputs = [...password.matchAll(/<input[^>]*>/g)].map((m) => m[0]).filter((tag) => tag.includes('type="password"')).map((tag) => tag.match(/\sid="([^"]+)"/)?.[1]);
    expect(inputs).toHaveLength(3);
    for (const id of inputs) expect(id).toBeTruthy();
    for (const id of inputs) expect(password).toMatch(new RegExp(`<label[^>]*for="${id}"`));
    expect(password).toMatch(/<input[^>]*name="revokeOthers"[^>]*checked/);
    expect(password).toContain("Sign out my other sessions.");
    expect([...password.matchAll(/<button[^>]*bg-primary[^>]*>/g)]).toHaveLength(1);
    expect(password).toMatch(/<button[^>]*bg-primary[^>]*type="submit"|<button[^>]*type="submit"[^>]*bg-primary/);
  });

  it("backup codes: a section heading and one quiet button to start; no code is on the page", () => {
    expect(codes).toMatch(/<h2[^>]*class="[^"]*\btext-xl\b[^"]*">Backup codes<\/h2>/);
    expect(codes).toMatch(/<button[^>]*border-input[^>]*>Make new backup codes</);
    expect(codes).not.toContain("bg-primary");
    expect(codes).not.toContain("data-testid");
  });

  it("sign out is a quiet button", () => {
    expect(signOut).toMatch(/<button[^>]*border-input[^>]*>Sign out</);
  });

  it("uses tokens only", () => {
    for (const html of [password, codes, signOut]) expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|\b(zinc|red|gray|slate|neutral)-\d{2,3}\b|dark:|outline-none/);
  });
});
