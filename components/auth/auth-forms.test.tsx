import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {}, push: () => {} }) }));

import { AcceptInvitationForm } from "./accept-invitation-form";
import { ForgotPasswordForm } from "./forgot-password-form";
import { LoginForm } from "./login-form";
import { MfaSetup } from "./mfa-setup";
import { PasswordField } from "./password-field";
import { ResetPasswordForm } from "./reset-password-form";

// No browser here: the first screen of each form is rendered to markup and checked for the things the
// restyle must keep: every box has a label bound to it, the password reveal is a real button tied to
// its box, there is exactly one main (solid) button, and nothing uses a raw colour. What the forms DO
// (sending, errors, the code step) is unchanged and is on the click-through list.
const screens: [string, string][] = [
  ["sign in", renderToStaticMarkup(<LoginForm />)],
  ["forgot password", renderToStaticMarkup(<ForgotPasswordForm />)],
  ["reset password", renderToStaticMarkup(<ResetPasswordForm token="t" />)],
  ["accept invitation", renderToStaticMarkup(<AcceptInvitationForm token="t" />)],
  ["authenticator, step 1", renderToStaticMarkup(<MfaSetup />)],
];

describe("the sign-in family of screens", () => {
  for (const [name, html] of screens) {
    describe(name, () => {
      it("binds every text box to a label", () => {
        const inputs = [...html.matchAll(/<input[^>]*type="(?:text|email|password)"[^>]*>/g)].map((m) => m[0]);
        expect(inputs.length).toBeGreaterThan(0);
        for (const input of inputs) {
          const id = input.match(/\sid="([^"]+)"/)?.[1];
          expect(id, input).toBeTruthy();
          expect(html, `a label for ${id}`).toMatch(new RegExp(`<label[^>]*for="${id}"`));
        }
      });

      it("has exactly one main button and it submits", () => {
        const main = [...html.matchAll(/<button[^>]*bg-primary[^>]*>/g)].map((m) => m[0]);
        expect(main).toHaveLength(1);
        expect(main[0]).toContain('type="submit"');
      });

      it("uses tokens only", () => {
        expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|\b(zinc|red|gray|slate|neutral)-\d{2,3}\b|dark:|outline-none/);
      });
    });
  }

  it("the password reveal is a button tied to its box, not a link-looking span", () => {
    const html = renderToStaticMarkup(<PasswordField label="Password" name="password" autoComplete="current-password" />);
    const id = html.match(/<input[^>]*\sid="([^"]+)"/)?.[1];
    expect(html).toMatch(new RegExp(`<button[^>]*type="button"[^>]*aria-controls="${id}"|<button[^>]*aria-controls="${id}"[^>]*type="button"`));
    expect(html).toMatch(/type="password"/);
  });

  it("the text links are underlined accent links at least 44 px tall on a phone", () => {
    const link = screens[0][1].match(/<a[^>]*href="\/forgot-password"[^>]*>/)?.[0] ?? "";
    expect(link).toMatch(/class="[^"]*\btext-primary\b[^"]*\bunderline\b/);
    expect(link).toContain("max-sm:min-h-11");
  });
});
