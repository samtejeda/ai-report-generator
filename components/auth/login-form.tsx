"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Field, fieldClass } from "@/components/ui/field";
import { linkClass } from "@/components/ui/link-style";
import { Note } from "@/components/ui/note";
import { authClient } from "@/lib/auth/client";
import { HOME_PATH } from "@/lib/auth/landing";
import { codeErrorMessage, codeStepExpired, signInErrorMessage } from "@/lib/auth/login-messages";
import { captureWait } from "@/lib/auth/rate-limit-wait";
import { resetFormWhenHidden, useResetWhenHidden } from "@/lib/ui/reset-when-hidden";
import { PasswordField } from "./password-field";

// Fixed messages only (lib/auth/login-messages.ts): never echo what the server said, and never
// reveal whether an address has an account.
export function LoginForm({ notice: initialNotice = null }: { notice?: string | null }) {
  const router = useRouter();
  // "Now sign in", shown once after an invitation was accepted (lib/auth/login-notice.ts).
  const [notice, setNotice] = useState(initialNotice);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // The password was accepted and a code is needed. The password is not kept in the page.
  const [codeStep, setCodeStep] = useState(false);
  const [useBackup, setUseBackup] = useState(false);
  // Only the address (never the password) is kept, so going back to the password step after an
  // expired code step does not make the person retype it.
  const [email, setEmail] = useState("");
  const emailId = useId();
  const codeId = useId();

  // Next keeps this page alive and hidden after sign-in and restores it: without this, coming back
  // shows the old code step with the button stuck on "Checking…". Nothing typed here is a draft.
  useResetWhenHidden(() => {
    setNotice(null);
    setMessage(null);
    setPending(false);
    setCodeStep(false);
    setUseBackup(false);
    setEmail("");
  });

  useEffect(() => {
    // The flag has done its job: a reload or a copied address does not show the notice again.
    if (initialNotice) window.history.replaceState(null, "", "/login");
  }, [initialNotice]);

  function finish() {
    // The cookie is already stored; refresh so server components render for the new session.
    router.replace(HOME_PATH);
    router.refresh();
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const typedEmail = String(form.get("email") ?? "");
    setPending(true);
    setNotice(null);
    setMessage(null);
    // The wait time of a 429 comes from its X-Retry-After header (lib/auth/rate-limit-wait.ts).
    const wait = captureWait();
    const { data, error } = await authClient.signIn.email(
      {
        email: typedEmail,
        password: String(form.get("password") ?? ""),
      },
      wait.fetchOptions,
    );
    if (error) {
      setMessage(signInErrorMessage(error, wait.seconds()));
      setPending(false);
      return;
    }
    if (data && "twoFactorRedirect" in data && data.twoFactorRedirect) {
      setEmail(typedEmail);
      setCodeStep(true);
      setPending(false);
      return;
    }
    finish();
  }

  async function onCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const code = String(form.get(useBackup ? "backup-code" : "otp-code") ?? "").trim();
    const trustDevice = form.get("trust-device") === "on";
    setPending(true);
    setMessage(null);
    const wait = captureWait();
    const { error } = useBackup
      ? await authClient.twoFactor.verifyBackupCode({ code, trustDevice }, wait.fetchOptions)
      : await authClient.twoFactor.verifyTotp({ code, trustDevice }, wait.fetchOptions);
    if (error) {
      setMessage(codeErrorMessage(error, wait.seconds()));
      setPending(false);
      // The challenge is over: the only way forward is the password again, so go back to it.
      if (codeStepExpired(error)) {
        setCodeStep(false);
        setUseBackup(false);
      }
      return;
    }
    finish();
  }

  if (codeStep) {
    return (
      <form ref={resetFormWhenHidden} onSubmit={onCode} className="flex flex-col gap-4">
        <p>{useBackup ? "Enter one of your backup codes. Each works once." : "Enter the 6-digit code from your authenticator app."}</p>
        <Field id={codeId} label={useBackup ? "Backup code" : "Code"}>
          {/* A distinct name per kind of code, the one-time-code hint, and the opt-outs the common
              password managers honour (1Password, LastPass, Bitwarden). Chrome's own manager has no
              documented opt-out, so a saved password may still be offered here; nothing sensitive
              leaves the browser either way. */}
          <input
            id={codeId}
            key={useBackup ? "backup" : "totp"}
            name={useBackup ? "backup-code" : "otp-code"}
            type="text"
            inputMode={useBackup ? "text" : "numeric"}
            autoComplete="one-time-code"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            data-1p-ignore
            data-lpignore="true"
            data-bwignore="true"
            data-form-type="other"
            required
            className={fieldClass}
          />
        </Field>
        <label className="flex items-start gap-3 max-sm:min-h-11">
          <input name="trust-device" type="checkbox" className="mt-1 size-5 shrink-0 accent-primary" />
          <span>Trust this device for 14 days. Only on a device you own and do not share. You will still need your password.</span>
        </label>
        {message ? (
          <Note tone="danger" role="alert">
            {message}
          </Note>
        ) : null}
        <Button type="submit" disabled={pending}>
          {pending ? "Checking…" : "Continue"}
        </Button>
        <Button type="button" variant="link" className="self-start px-0" onClick={() => setUseBackup((v) => !v)}>
          {useBackup ? "Use my authenticator app instead" : "Use a backup code instead"}
        </Button>
      </form>
    );
  }

  return (
    <form ref={resetFormWhenHidden} onSubmit={onSubmit} className="flex flex-col gap-4">
      {notice ? <Note role="status">{notice}</Note> : null}
      <Field id={emailId} label="Email">
        <input id={emailId} name="email" type="email" autoComplete="username" required defaultValue={email} className={fieldClass} />
      </Field>
      <PasswordField label="Password" name="password" autoComplete="current-password" />
      {message ? (
        <Note tone="danger" role="alert">
          {message}
        </Note>
      ) : null}
      <Button type="submit" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </Button>
      <Link href="/forgot-password" className={linkClass}>
        Forgot your password?
      </Link>
    </form>
  );
}
