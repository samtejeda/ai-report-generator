// A stand-in for the signed-in half of the real app, for the tests of scripts/ci/smoke-signed-in.mjs (no database, no
// network, no server). It follows what the first real run saw on 2026-12-03 (`next start`, Better Auth 1.7.29):
//   sign-in 200 with a password-only session; that session gets 401 from /api/me; `two-factor/enable` answers
//   `{ totpURI, backupCodes }`; `verify-totp` 200 with a complete session that REPLACES the first; /account 200 with
//   "You are signed in as <!-- -->owner"; /api/clients 200 `{ data: [] }`; sign-out 200 and revokes; a revoked cookie gets
//   401 from the API and, from /account, 200 with the shell and a streamed NEXT_REDIRECT to /login.
// Each `break` option is a mutation: one thing the real app could get wrong, which a check must notice.
import { randomBytes } from "node:crypto";
import { totpCode } from "./totp.mjs";

export type Break =
  | "sign_in_refused" // s01
  | "password_only_accepted" // s02
  | "enable_bad_body" // s03
  | "verify_refused" // s04
  | "account_without_owner_text" // s05
  | "clients_500" // s06
  | "clients_not_empty" // s06
  | "generation_status_200" // s11
  | "generate_500" // s12
  | "sign_out_does_not_revoke" // s08, s09, s10
  | "stale_page_shows_owner" // s09
  | "stale_page_no_redirect"; // s09

export const FAKE_PASSWORD = "abcde-fghjk-mnpqr-stuvw-xyz23";
export const FAKE_EMAIL = "smoke-test0@example.invalid";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
export const FAKE_BACKUP_CODES = ["bk-aaaa-1111", "bk-bbbb-2222"];
const COOKIE = "smoke_session";

export function fakeAuth(opts: { break?: Break; clock?: () => number } = {}) {
  const sessions = new Map<string, { verified: boolean }>();
  const issued: string[] = [];
  const codesAccepted: string[] = [];
  let enrolled = false;
  const now = opts.clock ?? Date.now;

  const newSession = (verified: boolean) => {
    const token = `tok${randomBytes(18).toString("hex")}`;
    sessions.set(token, { verified });
    issued.push(token);
    return token;
  };
  const cookieOf = (headers: Headers) => /(?:^|;\s*)smoke_session=([^;]*)/.exec(headers.get("cookie") ?? "")?.[1];
  const withCookie = (token: string, status = 200, body: BodyInit | null = "{}") =>
    new Response(body, { status, headers: { "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200` } });

  /** Answers a request the signed-in checks send, or undefined for one that belongs to the public part of the app. */
  function handler(req: { method: string; path: string; headers: Headers; body?: BodyInit | null }): Response | undefined {
    const { method, path, headers } = req;
    const sent = cookieOf(headers);
    const session = sent ? sessions.get(sent) : undefined;
    const bad = opts.break;
    const json = () => {
      try {
        return JSON.parse(String(req.body ?? "{}"));
      } catch {
        return {};
      }
    };

    if (method === "POST" && path === "/api/auth/sign-in/email") {
      const b = json();
      if (b.email !== FAKE_EMAIL) return undefined; // the public wrong-password checks
      if (bad === "sign_in_refused" || b.password !== FAKE_PASSWORD) return new Response("{}", { status: 401 });
      return withCookie(newSession(false));
    }
    if (method === "POST" && path === "/api/auth/two-factor/enable") {
      if (!session || json().password !== FAKE_PASSWORD) return new Response("{}", { status: 401 });
      enrolled = true;
      if (bad === "enable_bad_body") return new Response(JSON.stringify({ totpURI: "not a uri" }), { status: 200 });
      return new Response(JSON.stringify({ totpURI: `otpauth://totp/Smoke%20practice:${FAKE_EMAIL}?secret=${SECRET}&issuer=Smoke%20practice&digits=6&period=30`, backupCodes: FAKE_BACKUP_CODES }), { status: 200 });
    }
    if (method === "POST" && path === "/api/auth/two-factor/verify-totp") {
      const code = String(json().code ?? "");
      if (!session || !enrolled || bad === "verify_refused" || code !== totpCode(SECRET, now())) return new Response("{}", { status: 401 });
      codesAccepted.push(code);
      if (sent) sessions.delete(sent); // the complete session replaces the password-only one
      return withCookie(newSession(true));
    }
    // From here on a request WITHOUT any cookie is a public check (no cookie is refused or redirected by the public fake).
    if (!sent) return undefined;
    const complete = Boolean(session?.verified);
    if (path === "/api/me") {
      if (complete || (session && bad === "password_only_accepted")) return new Response(JSON.stringify({ id: "u", role: "owner" }), { status: 200 });
      return new Response("{}", { status: 401 });
    }
    if (path === "/api/clients") {
      if (!complete) return new Response("{}", { status: 401 });
      if (bad === "clients_500") return new Response("{}", { status: 500 });
      const data = bad === "clients_not_empty" ? [{ id: "c1" }] : [];
      return new Response(JSON.stringify({ data, limit: 50, offset: 0 }), { status: 200 });
    }
    const notFound = () => new Response(JSON.stringify({ error: { code: "not_found", message: "Not found." } }), { status: 404 });
    if (method === "GET" && /^\/api\/reports\/[0-9a-f-]{36}\/generation$/.test(path)) {
      if (!complete) return new Response("{}", { status: 401 });
      if (bad === "generation_status_200") return new Response(JSON.stringify({ data: null }), { status: 200 });
      return notFound();
    }
    if (method === "POST" && /^\/api\/reports\/[0-9a-f-]{36}\/sections\/[0-9a-f-]{36}\/generate$/.test(path)) {
      if (!complete) return new Response("{}", { status: 401 });
      if (bad === "generate_500") return new Response("{}", { status: 500 });
      return notFound();
    }
    if (path === "/account") {
      if (complete) {
        const text = bad === "account_without_owner_text" ? "<p>Account</p>" : "<p>You are signed in as <!-- -->owner<!-- -->.</p>";
        return new Response(text, { status: 200 });
      }
      if (bad === "stale_page_shows_owner") return new Response("<p>You are signed in as <!-- -->owner<!-- -->.</p>", { status: 200 });
      if (bad === "stale_page_no_redirect") return new Response("<p>Loading…</p>", { status: 200 });
      return new Response('<p>Loading…</p><script>self.__next_f.push([1,"8:E{\\"digest\\":\\"NEXT_REDIRECT;replace;/login;307;\\"}"])</script>', { status: 200 });
    }
    if (method === "POST" && path === "/api/auth/sign-out") {
      if (sent && bad !== "sign_out_does_not_revoke") sessions.delete(sent);
      return new Response("{}", { status: 200, headers: { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0` } });
    }
    return undefined;
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const res = handler({ method: init?.method ?? "GET", path: url.pathname, headers: new Headers(init?.headers), body: init?.body as BodyInit | null | undefined });
    return res ?? new Response("{}", { status: 404 });
  }) as typeof fetch;

  return {
    handler,
    fetchImpl,
    countSessions: async () => sessions.size,
    /** Every value that must never reach a log line. */
    secrets: () => ({ password: FAKE_PASSWORD, secret: SECRET, backupCodes: FAKE_BACKUP_CODES, codes: codesAccepted, cookies: issued }),
  };
}
