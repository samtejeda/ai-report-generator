# MANUAL-TEST.md

A click-through of everything built so far, in a browser against the real app and the Neon `dev` database. Automated tests (CI) already cover each route one at a time, including cross-practice and role checks; this script covers what they cannot: whether the screens, the messages and the flows make sense to a person. Written 2026-10-28 from `API.md` and the code on `main`; every "Expect" below is what those say should happen, so a mismatch is a finding, not necessarily your mistake.

**Synthetic data only.** Invent every client name, date of birth and note. Nothing real goes into `dev`.

Mark each step Pass, Fail or Skip in the results table at the end. For a Fail, write what you did, what you saw and what you expected (no screenshots of anything with a secret in it). Hand the table to the supervising session; it checks the audit log from the database afterwards (there is no audit screen).

## What can and cannot be tested today

| Part | Needs | Status 2026-11-09 |
|---|---|---|
| A. Owner: sign-in, account, clients, reports, admin screens | The owner account (exists on `dev`, MFA on) | **Done 2026-10-28 to 2026-11-06** (results file). Left over: A3.4 and A4.5 (server limits, go to the Postman pass) |
| D. Edge cases and abuse | Same | D3 to D7 done. **D1 and D2 not run** (D1 can run now; D2 is a 2-hour wait). **D8 blocked** (Tailscale) |
| C1. Generate with no endpoint set; an endpoint the server must refuse | Same | **Done** |
| C2. Generate that succeeds, then edit and Finalize | Tailscale on this machine, `tailscale serve` in front of Ollama, the endpoint set on the practice | **Blocked: Tailscale is not installed here.** A report only becomes `generated` when generation succeeds, so Finalize (and the Finalize-with-unsaved-text check, #87) cannot be reached without it |
| B. Associate roles | An associate user | **Can run now, by hand:** invitations are merged (#84) and `0015` and `0016` are on `dev`; use the "Invite an associate by hand" steps. The invitation screens are merged (#90); use the screen steps in B (G below is the longer checklist for them) |
| B. Admin steps (B9 to B12) | An admin user | **Not run, on purpose.** Sam's decision (2026-11-09): only the owner and associate roles are in use; the admin role may not be needed. The steps stay in this file in case it comes back |
| F. Word export, by address (no button yet) | A report with some saved text | **Can run now** (#85 is merged); the draft case only, since a finalized report needs C2 |
| G. Invitation screens | Merged (#90, 2026-11-09) | **Can run now.** The builder's short click-through is in B ("Invite an associate by the screens"); G is the fuller list |
| H. Export button | Merged (#91, 2026-11-09) | **Can run now** (a report with some saved text; the draft case only until C2 works). Not yet clicked through in a browser; the builder's rows D9 to D12 and B18 cover the same ground in short form |
| I. Generate and Regenerate | Merged (feat/generate-ui) | **I1 to I3 can run now.** I4 to I8 need C2 (a working endpoint, Tailscale). The notes box rows (I9 to I12 and I19 to I25) need only real mode (`INFERENCE_MODE=real`) and a synthetic report, **not** an endpoint; the Generate rows I13 to I17 need real mode plus the endpoint and the practice owner's methodology (Phase B). Notes are stored on the server since feat/report-notes-ui |
| J. Authenticator enrollment with the QR code | This branch merged (feat/mfa-qr-code); a person with no two-step sign-in yet; a phone with an authenticator app | **Can run once merged.** Not clicked through in a browser; the QR was only checked by decoding the drawing with Apple's CoreImage detector |
| E. A second practice cannot see the first | A second practice made by `bootstrap-owner.mjs` on `dev` | Optional; a database write on the shared `dev` database, so only with Sam's go-ahead (dry run first, host checked) |

Roles are still covered in CI at the route level (`authz.integration.test.ts`, 31 tests, and the admin and client suites), so part B is about the screens, not about whether access control holds.

**Everything not yet run, in one place (2026-11-09).** Browser: A1.6, D1, D2, C2.1 to C2.7, D8, Finalize with unsaved text (needs a `generated` report), the refused-save screen with two tabs (optional; the feature may be removed, decisions row 15), B1 to B8 and B13 to B17 (admin steps B9 to B12 skipped), E1 to E3, F1 to F10, G (can run now), H (after it merges). Server-side checks the browser cannot reach are in [POSTMAN-PASS.md](POSTMAN-PASS.md), none run yet.

## 0. Setup

1. Make sure the main checkout is on `main` and up to date: `git checkout main && git pull`. Sign-out leaves some pages in a stale state (results, finding 13): if a screen looks stuck after signing out or back in, refresh it.
2. Start the app from the main checkout: `npm run dev`. If Next asks about "Claude Code detected", choose Skip. Do not use the `-auth` worktree's server (old code). Open `http://localhost:3000`.
3. Keep that terminal visible. Development email is printed there (verification, password reset, "password changed", "two-step sign-in was turned on").
4. Have your authenticator app and the owner's backup codes ready. You need a second browser profile or a private window for the multi-session steps.
5. Ollama is running with `qwen3:1.7b` on this machine already (checked 2026-10-28). The laptop has 8 GB: close other heavy apps before Part C.

## 0b. Auth smoke (click this after ANY change to sign-in, sign-out, MFA, sessions, the auth route or the proxy)

Added 2026-12-02 after #139 made every auth POST answer 500 under `next dev` while all tests passed. Two minutes, owner profile:
1. In a private window, sign in with the owner's email and password, then the authenticator code. Expect: the Clients page, no error.
2. On the Account page click **Sign out**. Expect: "Signing out..." then the sign-in page, never "Could not sign out".
3. Sign in again the same way. Expect: it works.
4. Sign in with a wrong password. Expect: "Email or password is incorrect", nothing else.
5. Look at the `npm run dev` terminal while doing 1 to 4: no red `⨯` error blocks, no 500 lines for `/api/auth/*`.
Record the result in the Results table at the bottom (date, commit, pass or fail).

## A. Owner

**A1. Public pages and sign-in**

| # | Do | Expect |
|---|---|---|
| A1.1 | Open `/` and `/clients` while signed out | Sent to `/login`; no client data visible |
| A1.2 | Sign in with a wrong password | A generic failure; the same message you would get for an unknown address |
| A1.3 | Sign in with the right password, in a **private window** | The code step appears (authenticator or backup code). In your everyday window a 14-day trusted-device cookie may skip it |
| A1.4 | Enter a wrong code, then the right one | Wrong is refused; right signs you in |
| A1.5 | Sign out from `/account`, sign in again using a backup code instead | Works once; that code is spent (try it a second time later: refused). You may have fewer than 10 codes left, and there is no screen to renew them yet |
| A1.6 | Sign in again with "Trust this device for 14 days" ticked | Next sign-in skips the code step but still asks for the password |
| A1.7 | `/forgot-password` with your address, then with a made-up address | Same message in the browser both times; the terminal prints a reset link only for the real one (a "user not found" warning in the terminal for the made-up one is the server's own log, not shown to the browser) |
| A1.8 | Use the printed link, set a new password of at least 12 characters, then sign in | Old password refused, new one works; all other sessions ended; "password changed" email printed |

**A2. Account**

| # | Do | Expect |
|---|---|---|
| A2.1 | `/account` | Shows your role (owner) and the change-password form |
| A2.2 | Change password with the wrong current password | Refused |
| A2.3 | Change it correctly with "sign out my other sessions" ticked | Succeeds; a second browser profile signed in earlier is signed out on its next click |

**A3. Clients**

| # | Do | Expect |
|---|---|---|
| A3.1 | `/clients` | Empty list (0 clients on `dev` at the last check) and a "New client" link |
| A3.2 | New client with only a name | Created; appears in the list |
| A3.3 | New client with name, date of birth, grade level and external ID | Created with all four fields |
| A3.4 | Submit the form with an empty name, and with a 300-character name | Refused with a clear message, nothing created |
| A3.5 | Open a client, edit a field, save; clear an optional field | Saved; the cleared field is empty |
| A3.6 | Try an address like `/clients/not-an-id` and a made-up valid-looking id | The 404 page for both |

**A4. Reports (before generation)**

| # | Do | Expect |
|---|---|---|
| A4.1 | On a client page, "New report" | A draft report with one empty box per template section |
| A4.2 | Type text in one section and save | Saved as version 1; the history lists it as a person's edit (today it shows the raw `human_edit` and no author; see the results) |
| A4.3 | Edit and save the same section again | A new version; the older one stays in the history |
| A4.4 | Open the same report in the second browser profile, save there, then save in the first | The first save is refused as out of date (someone saved first) and tells you so; no text is lost silently |
| A4.5 | A section with 20 001 characters | Refused |
| A4.6 | Empty section: is a "Generate test text" button shown? | Yes on each empty prose section; disabled while that box holds unsaved text |

**A5. Admin screens (owner only)**

| # | Do | Expect |
|---|---|---|
| A5.1 | `/admin` | An index of three screens: users, assignments, inference endpoint |
| A5.2 | `/admin/users` | One person (you), deactivated people would be listed too; no buttons for yourself |
| A5.3 | `/admin/assignments` | Empty; the Assign form offers no one yet (no associates or admins exist) |
| A5.4 | `/admin/inference-endpoint` | Shows "not set" and a form |
| A5.5 | Soft-delete the client with no reports (owner's delete button) | Disappears from the list; its page now shows the 404 page |

## C1. Generation without a model (works now)

| # | Do | Expect |
|---|---|---|
| C1.1 | On an empty section of a draft report, press "Generate test text" with no endpoint set | A fixed message that no inference endpoint is set up; the report stays `draft`; nothing was sent anywhere |
| C1.2 | `/admin/inference-endpoint`: enter a made-up address that is not a `*.ts.net` address, for example an `https://example.com` address | Refused by the server |
| C1.3 | Enter a plain `http://` Tailscale-looking address | Refused |
| C1.4 | (Needs a sign-in from the last 30 minutes; if refused, sign in again) Enter `https://test-box.tailnet-name.ts.net` (a well-formed Tailscale-shaped address that does not exist), save; then press Generate on an empty section | The request fails (the server cannot reach the address); the report moves to `error` and the page shows its fixed error note; **no fallback to any other model**; the Generate button is offered again |
| C1.5 | **Clear the endpoint again** on `/admin/inference-endpoint` | Shows "not set". Do not leave a fake endpoint on the practice |

## C2. Generate, edit, Finalize (blocked until Tailscale is set up)

When Tailscale is installed and `tailscale serve` exposes Ollama as an `https://<machine>.<tailnet>.ts.net` address (tailnet only, **not** Funnel; Funnel is public and is stop-and-ask), set that address as the endpoint and run:

| # | Do | Expect |
|---|---|---|
| C2.1 | Generate on an empty section | The section fills with the test model's placeholder text, marked as the test model's; the report becomes `generated` |
| C2.2 | Look at the generated report | Sections with text offer **Regenerate test text**; an empty section still offers **Generate test text** (regenerate-section and the generate screen are merged; see part I) |
| C2.3 | Edit the generated text and save | New version; the "test model's text" marker goes away |
| C2.4 | Check the history of that section | Shows the generated version first, then your edit |
| C2.5 | Press Finalize | The report becomes `finalized`; every box is read only; there is no way back |
| C2.6 | Try to save a section on the finalized report (second browser, old page) | Refused |
| C2.7 | Finalize a report whose text is still the test model's | It **lets you** (known gap, `PROGRESS.md` decisions table row 1); decide whether that is acceptable before real data |

## D. Edge cases and abuse

| # | Do | Expect |
|---|---|---|
| D1 | Sign in with a wrong password eleven times in 15 minutes | A "too many attempts" response on the eleventh (the limit is 10 per 15 minutes per address, raised from 5 on 2026-10-30); it clears after the window |
| D2 | Leave a session idle for over 2 hours, then click | Sent to sign in again (idle limit 2 hours; absolute limit 12 hours) |
| D3 | Open `/admin/users` and any page while signed out | Sent to `/login` |
| D4 | Paste a client or report address from the first browser into a signed-out one | Sent to `/login`, then nothing about the client is shown |
| D5 | In the address bar, open `/api/clients`, `/api/me`, `/api/admin/users` while signed in | JSON for yourself only; no password hashes or other practices' data anywhere in it |
| D6 | Open `/api/health` signed out | `{"status":"ok"}` and nothing else |
| D7 | Look at your own row on `/admin/users` | No buttons at all (you cannot change, deactivate or reset yourself) |
| D8 | Start four Generate requests across two reports quickly (with a working endpoint) | At most 2 run at once; the rest get the "try again in N seconds" message |
| D9 | Open a draft report (any status except finalized) and press **Download Word file** | A new tab opens briefly and the browser saves `report-<report id>.docx` (no client name in the file name); the report tab is unchanged. The note under the button says the file starts with a line that says DRAFT, not finalized. Open the file: that line is its first line and in every page header |
| D10 | Save a section, then download again | The file holds the saved text. A finalized report shows no DRAFT note and the file has no DRAFT line |
| D11 | Type in a section without saving, then press **Download Word file** | A popup lists the unsaved sections in red and says the unsaved text will not be in the file. Focus is on **Go back and save**; Esc does the same and puts the cursor in the first unsaved box; no download starts. Press the button again and choose **Download anyway**: the file downloads and what you typed is still in the box. Check at phone width (375px) and with the keyboard only |
| D12 | Press **Download Word file** 21 times within 10 minutes | The 21st opens a tab with the server's fixed 'Too many requests' sentence (no wait time); the report tab is untouched. The hint under the button names the limit |

## B. Associate and admin

An associate can now be created by invitation, from the owner screen `/admin/invitations` and the public `/accept-invitation` page (see the screen steps below; the console steps after them still work). The admin role is not in use (Sam, 2026-11-09: only owner and associate), so skip B9 to B12 and the "to admin" half of B13. Sign in as each person in a separate browser profile.

**Invite an associate by the screens** (needs the migrations `0015` and `0016` applied to `dev`; synthetic address only; nothing is sent by email, the link is printed in the dev server terminal):

1. Sign in as the owner (a sign-in from the last 30 minutes is needed to invite: if the screen says so, sign out and in again). Open Practice, then "Invite an associate". Enter `associate-test@example.com` and press "Invite an associate". Expect the sentence "Invitation created. If the address can receive it…" and the invitation in the list as Pending with Resend and Revoke. Inviting an address that already has an account shows the same sentence.
2. In the terminal running `npm run dev`, find the line starting `[dev email] to=associate-test@example.com` and copy the whole link (`/accept-invitation?token=…`).
3. Open the link in a separate browser profile (signed out). The address bar changes to `/accept-invitation` at once. Enter a name, a password of 12 or more characters twice (try the Show password buttons) and press "Create account". Expect a move to the sign-in page with "Your account is ready. Sign in now…". Try a short password first: expect a message and the form kept. Reload the accept page after the address bar changed: expect "This invitation link is not valid."
4. Sign in as the new person; you are sent to set up an authenticator app. Then see no clients. As the owner, assign one (Practice, Client assignments); the new person now sees it.
5. As the owner, the invitation is now Accepted and has no buttons. Invite another address, press Revoke (confirm), then open its link: expect the same "not valid" sentence as any bad link.

**Invite an associate by hand** (needs the migrations `0015` and `0016` applied to `dev`, which is Sam's go-ahead; synthetic address only, for example `associate-test@example.com`; nothing is sent, the link is printed in the dev server terminal):

1. Sign in as the owner (sign in again if the last sign-in was more than 30 minutes ago; creating an invitation needs that).
2. On any page of the app, open the browser console and run `await (await fetch('/api/admin/invitations', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({email: 'associate-test@example.com'})})).json()`. Expect `{data: {id, email, role: "associate", status: "pending", expiresAt}}`.
3. In the terminal running `npm run dev`, find the line starting `[dev email] to=associate-test@example.com` and copy the token after `token=` (43 characters).
4. In a separate browser profile (or signed out), open any page of the app and run `await (await fetch('/api/invitations/accept', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({token: '<the token>', name: 'Test Associate', password: '<a password of 12 or more characters>'})})).json()`. Expect `{data: {status: "accepted"}}` and no sign-in. Run it again: expect `{error: {code: "invalid_invitation", ...}}` (a link works once).
5. Sign in as the new person on `/login`: you are sent to set up an authenticator app, as everyone is. Then continue with B1.
6. Back as the owner, `await (await fetch('/api/admin/invitations')).json()` shows the invitation as `accepted`.

Also worth trying: invite an address that already has an account (for example your own owner address): you get the same answer as for a new address, no mail line appears in the terminal, and the address is not revealed.

| # | As | Do | Expect |
|---|---|---|---|
| B1 | Associate | `/clients` before any assignment | Empty list |
| B2 | Associate | Create a client | Created and visible at once (auto-assigned to them) |
| B3 | Owner | Create another client | Associate does not see it; typing its address gives the 404 page |
| B4 | Owner | `/admin/assignments`: assign that client to the associate | Associate sees it on their next click |
| B5 | Owner | End the assignment | Associate loses it on their next click |
| B6 | Associate | Open `/admin` and `/admin/users` | The 404 page for both |
| B7 | Associate | Edit an assigned client; try to delete it | Edit works; no delete button, and a direct delete request is refused |
| B8 | Associate | New report, generate, edit, finalize on an assigned client | Same as the owner's flow (needs C2 to go further than editing) |
| B9 | Admin | `/clients` before any grant | Empty list |
| B10 | Owner | Assign (grant) one client to the admin | Admin sees exactly that client, read only: no "New client", no edit form, no "New report", no Generate, no Finalize |
| B11 | Admin | Open a report on the granted client | Text readable, nothing editable |
| B12 | Admin | `/admin` | The 404 page (the screens are owner only; the user list is available to an admin through the API only) |
| B18 | Admin | Open a report on the granted client | No **Download Word file** link (opening `/api/reports/<id>/export?format=docx` directly is refused with 403); the associate on that client sees the link and a person who cannot see the report gets the 404 page |
| B13 | Owner | `/admin/users`: change the associate's role to admin, then back | Allowed; the assignments they held stay with them |
| B14 | Owner | Deactivate the associate | Their next click sends them to sign in; the address stays reserved |
| B15 | Owner | Reactivate them | They can sign in again with the same password and authenticator |
| B16 | Owner | Reset the associate's authenticator (needs a sign-in from the last 30 minutes) | They are asked to enroll a new phone at their next sign-in |
| B17 | Owner | Try to deactivate or change your own role | No button |

## E. Second practice (optional, needs Sam's go-ahead)

Create a second practice with `scripts/bootstrap-owner.mjs` (dry run first, check the host it prints, then `--apply`). Sign in as that owner in another profile.

| # | Do | Expect |
|---|---|---|
| E1 | `/clients` and `/admin/users` | Empty, and only that practice's own people |
| E2 | Paste a client or report address from practice 1 | The 404 page |
| E3 | Call `/api/clients/<practice 1 id>` and `/api/reports/<practice 1 id>` | 404, identical to a missing id |

## F. Word export, by address (can run now; the button comes later, see H)

The route is merged (#85) but no screen calls it yet. Open a report page, copy its id from the address (`/reports/<id>`), then open `/api/reports/<id>/export?format=docx` in the address bar while signed in. Use a **draft** report with saved text in at least two sections and one section left empty. Open the file in Word or Pages. (A finalized report needs C2, so F10 waits.)

| # | Do | Expect |
|---|---|---|
| F1 | Open the export address for the draft report | The browser saves `report-<id>.docx`; nothing about the client is in the file name |
| F2 | Open the file | First line says `DRAFT, not finalized`, and every page header says it too |
| F3 | Read the body | Each section's title, in order, with its **current** saved text; the empty section shows `[Not yet written]` |
| F4 | Look for names | No client name, practice name, email or author anywhere in the text or in File > Properties; anything found is a finding |
| F5 | Edit a section and save, then export again | The new text is in the file |
| F6 | Type in a section and **do not save**, then export | The unsaved text is **not** in the file (this is why the button will warn first, H3) |
| F7 | Save a section containing `<b>bold</b> & "quotes"` and a line break, then export | The characters appear literally, nothing is bold, nothing breaks |
| F8 | Change the address to `format=pdf`, then remove `format`, then add `&x=1` | Each shows a JSON error (validation failed), no file |
| F9 | Open the export address while signed out | Sent to `/login`; no file |
| F10 | Export a **finalized** report | No `DRAFT` line, no header (blocked until C2) |
| F11 | As an admin (even with a grant on that client): open the export address | Refused (403); the owner's audit shows `authz.denied`. **Skipped: the admin role is not in use** |
| F12 | As an associate not assigned to that client | The same 404 as a made-up report (needs B) |

The 21st export in 10 minutes is a 429 (limit 20 per person); that is in [POSTMAN-PASS.md](POSTMAN-PASS.md) because it takes a script.

## G. Invitation screens (merged in #90, 2026-11-09)

The builder's short click-through is in part B, "Invite an associate by the screens". This is the fuller checklist for the same screens, from the request:

| # | Do | Expect |
|---|---|---|
| G1 | Owner opens the invitations screen | "Invite an associate" (email only) and a list with a status for each invitation (pending, accepted, expired, revoked) |
| G2 | Associate and admin try the same address | The 404 page |
| G3 | Invite a new address, then invite your own owner address | The same success message both times; the second prints no mail line in the dev terminal |
| G4 | Copy the link from the dev terminal, open it in another browser profile | The page asks for a name and a password twice (show/hide works); the token is gone from the address bar |
| G4b | Open a link that was never issued (change a letter), or `/accept-invitation` with no token | The same "This invitation link is not valid" page, with no form; the token is gone from the address bar even here |
| G5 | Open the same link again after accepting, and a link with a letter changed | **The page itself says "This invitation link is not valid" and shows no form** (nothing to submit), the same page both times and the same as for a missing token; it never says used or changed |
| G6 | Short password, passwords that do not match | Plain refusals; nothing is created |
| G7 | After accepting: sign in as the new person | Sent to authenticator setup; after it, no clients (B1) |
| G8 | Owner assigns one client to them (B4) | They see it on their next click |
| G9 | Resend an invitation, then try the old link | The old link shows the not-valid page with no form; the new one shows the form |
| G10 | Revoke a pending invitation, then try its link | The page says "This invitation link is not valid" with no form (the same page as G5, no mention of revoked); the list says revoked |
| G11 | Wait over 30 minutes after signing in, then invite | A "sign in again" message, not a raw error |
| G12 | Use the page at 375 px wide and with the keyboard only | Everything reachable; nothing cut off |
| G13 | After accepting, press Back; also press Back after opening an unusable link | The token and password are not shown again, and no token is in the address bar or history in either case |

Sending real mail is not built (Resend, decisions row 8): the link only appears in the dev terminal until it is.

## H. Export button (merged #91, 2026-11-09; not yet clicked through in a browser)

| # | Do | Expect |
|---|---|---|
| H1 | Open a report as the owner and as an assigned associate | The "Download Word file" button is there |
| H2 | Open a report as an admin | No button. **Skipped: the admin role is not in use** |
| H3 | Type in a section, do not save, press the button | A red list names the unsaved sections and says their text will not be in the file; "Go back and save" is the default (Esc and the focused button); "Download anyway" is the second choice and does download |
| H4 | Read near the button | A plain sentence that a report not finalized downloads with a "DRAFT, not finalized" line |
| H5 | Press the button 21 times in 10 minutes | A short wait message, no raw error |
| H6 | Use the button at 375 px and with the keyboard only | Reachable and readable |

## I. Generate and Regenerate (merged #111; not yet clicked through in a browser)

Stub mode is the dev default (`INFERENCE_MODE=stub`): no notes box, "test text" wording. Real mode needs `INFERENCE_MODE=real`, the practice's endpoint and a real methodology version (Phase B), so I13 to I17 are **blocked** until then. I1 to I3 can run now. The notes box itself (I9 to I12 and I19 to I25) needs only `INFERENCE_MODE=real` on a synthetic report; saving notes never calls the model. Use synthetic text only.

| # | Do | Expect |
|---|---|---|
| I1 | Open a draft report as the owner (stub mode) | Each empty section has **Generate test text** and a note that it is a test model's placeholder. No "Session notes" box |
| I2 | Press it with no endpoint set | One sentence: text generation is not set up for this practice yet, nothing was sent. The report stays `draft`. No raw server text |
| I3 | Open the report as an associate who is not assigned to the client | The 404 page (no controls, no client name) |
| I4 | (needs C2: a working endpoint) After a generation the report is `generated` | Sections with text offer **Regenerate test text**; empty ones still offer **Generate test text** |
| I5 | Edit a generated section and save, then press Regenerate on it | A dialog "Replace your own text?" says your text will be replaced by a new version and stays in the history. **Keep my text** has focus and Esc does the same; **Replace with a new version** makes a new version. Check the history: your edit is still there |
| I6 | Type in section A without saving, press Regenerate on section B | A red list names A. **Go back and save** has focus (Esc the same, cursor to A); **Generate anyway** goes ahead and what you typed is still in A |
| I7 | Type in the section you are about to regenerate, without saving, and press Regenerate | The red list with one button, **Go back and save**; nothing is sent |
| I8 | While a run is going | Save, Finalize and the other Generate buttons are disabled; the line under Save says saving is paused; a status line says it can take a few minutes; there is no progress bar |
| I9 | (real mode) Open a draft report that has no notes yet | A **Session notes** box above the sections; it says "Loading your notes…" and is read-only for a moment, then "Nothing saved." and you can type. The Generate buttons are disabled with "Add your session notes above first." until you type |
| I10 | (real mode) Type a few lines, wait about 2 seconds | The line next to the box goes "Saving…" then "Saved". Switch to another browser tab, copy something, come back: the notes are still there (switching tabs must not clear them) |
| I11 | (real mode) Type notes, wait for "Saved", open the client page, come back | The notes are still there (leaving the page keeps them). Type more and leave within a second: coming back, the last words are there too |
| I12 | (real mode) Wait for "Saved", reload the page, then open the same report in a second browser (same sign-in) | After the reload the notes are back (nothing about them is in the address bar). The second browser shows the same notes. Press **Clear notes**: a dialog "Clear these notes?" says they are deleted and cannot be undone. **Keep my notes** has focus and Esc does the same (nothing changes). **Clear notes** empties the box, the line says "Nothing saved.", and after a reload it is still empty |
| I13 | (real mode) Generate from very short notes | **Before** anything is written, a dialog says what is missing (observations, test scores, quotes, family context) and that the section will contain "[Please provide]" where the notes do not support it. **Add more notes** has focus (Esc the same, cursor in the notes box); **Go ahead anyway** writes the section |
| I14 | (real mode) Generate a section that gets review flags | A "Review this section" note with one plain sentence per flag. It is still there after a reload and is gone after you save the section |
| I15 | (real mode) Hit a limit, or stop the model | One fixed sentence (a wait time for the limit, "nothing was saved" for a model that did not answer), and your notes are still in the box |
| I16 | (real mode) Close the page during a run, reopen after about 6 minutes | The report is back to its earlier status on its own; the page shows the reload note while it is still generating |
| I17 | (real mode) Two people: one saves a section while the other regenerates it | The second gets the fixed "changed while you were working" sentence, the page refreshes, nothing is overwritten |
| I18 | All of the above at 375 px and with the keyboard only | Reachable and readable; every dialog is closable with Esc |
| I19 | (real mode) Failed-save recovery: type notes, then switch the browser to Offline (devtools, Network) and type more | The line says "Not saved, retrying" and your text stays exactly as typed. Go back online: within about 30 seconds it says "Saving…" then "Saved", and a reload shows the latest text |
| I20 | (real mode) While offline with unsaved text, try to close the tab or reload | The browser asks whether to leave. Once the line says "Saved" there is no question |
| I21 | (real mode) Select all the text in the box and delete it | The box is empty and the line says "The box is empty. Your saved notes are kept until you press Clear notes." The Generate buttons are disabled. **Reload: the saved notes come back** (emptying the box never deletes them); only Clear notes does |
| I22 | (real mode) With saved notes, open the report in a second browser, change the notes there and wait for "Saved"; go back to the first browser's tab and then leave and return to the report page | The first browser shows the newer text (a page you did not type in is read again when you return). If you had typed something there that was not saved yet, your typed text stays instead |
| I23 | (real mode, needs the endpoint) Type notes and press Generate straight away (before "Saved") | It waits for the save, then generates from exactly what is in the box. If the notes cannot be saved (the browser is offline), nothing is generated and the page says the notes could not be saved yet |
| I24 | (real mode) Finalize a generated report | The Session notes box is read-only and empty with "Notes are removed when a report is finalized." and no Clear button. An admin with a grant sees no notes box at all. Reload: still empty |
| I25 | (real mode) The Session notes box at 375 px and with the keyboard only | Label, text, status line and Clear notes fit without sideways scrolling; Tab reaches the box and the Clear notes button; a screen reader announces "Saving…", "Saved" and "Not saved, retrying" as they change |

## J. Authenticator enrollment with the QR code (feat/mfa-qr-code; not yet clicked through in a browser)

Needs a person who has not set up two-step sign-in yet: an associate the owner has just invited (see B, "Invite an associate by the screens") or a colleague whose authenticator the owner reset (B16). Do not reset your own owner account for this. The wording on this screen is a placeholder until the practice owner's wording arrives. Use a synthetic address and a throwaway password.

| # | Do | Expect |
|---|---|---|
| J1 | Sign in as the new person and reach **Set up two-step sign-in**, before typing the password | Plain words say you need an authenticator app on your phone and, if you have none, to install one first (examples: Google Authenticator, Microsoft Authenticator, your password manager's built-in one) |
| J2 | Confirm the password. On the next screen scan the QR code with an authenticator app on a **phone** (the page open on a computer) | The app offers to add an account named for the practice and the address; the 6-digit code it shows is accepted at "Verify and turn on" and the backup codes appear |
| J3 | Start again (use **Reset** by the owner, B16) and this time enter **only the setup key** by hand, ignoring the QR code | The app accepts the key (time-based), its code is accepted. Finishing never needs the QR code |
| J4 | Open the page on the phone that holds the authenticator itself (no second device) | The note about the same phone is visible; the QR code can be skipped; copy or type the key into the app and finish |
| J5 | Have **no** authenticator app installed and read step 1, then install one and continue | The install hint is on the first screen, before the password; after installing you can carry on from the same screen |
| J6 | At **375 px** wide (browser dev tools, phone size) on both steps | No sideways scroll; the QR code is about 250 px, fully visible with a white margin all round; the key wraps rather than running off the screen |
| J7 | Turn the browser or system to dark mode, reopen the code step | The QR code is still dark squares on a white square (it scans); nothing else breaks |
| J8 | With a screen reader or the keyboard only: Tab through the code step | The QR code is announced as "QR code for your authenticator app" (and not as the key); the key text is readable; Tab goes to the Code box, then the button; you can finish without the QR code |
| J9 | On the code step, open the page source or Elements panel and search for the setup key | It appears once, as the text of the key box, and in no attribute (no alt, title, aria-label, data attribute or address). Reload: no QR code, no key, back at the password step |
| J10 | Finish enrollment, press **I have saved them**, then press the browser's Back button | Neither the QR code nor the key nor the backup codes are on the page; nothing was sent to any other site (Network panel shows only this site's requests) |
| J11 | After the code step, leave the page for another page and come back before verifying | Setup starts again at the password; no QR code or key is left on the hidden page |

## M. Account page, restyled (feat/restyle-account; not yet clicked through in a browser)

The Account page (`/account`): change password, backup codes and sign out. Nothing they do changed; look for layout, colour and focus. Use a synthetic person who is signed in with two-step sign-in on.

| # | Do | Expect |
|---|---|---|
| M1 | Open `/account` on a desktop window | One card, serif title "Account", "You are signed in as ...", then three sections separated by thin lines: **Change password** (serif section heading, three labelled password boxes each with a **Show** button, a checked "Sign out my other sessions." box, one solid green **Change password**), **Backup codes** (a sentence and a quiet **Make new backup codes** button) and a quiet **Sign out** button. The theme button is in the top bar only, not in the card |
| M2 | Change the password with a wrong current password, then with two different new passwords | A boxed red-edged message in words each time; typed passwords stay in the boxes after a refusal from the server and the page does not jump |
| M3 | Change the password correctly | A boxed "Your password was changed." note, boxes emptied |
| M4 | **Make new backup codes**, enter the password, then **Make new codes** | The list appears in a tinted two-column box in monospace, with **Copy codes** (quiet) and **I have saved them** (the one solid button); **Copy codes** shows a boxed note; **I have saved them** removes the list. **Cancel** on the password step returns to the first state |
| M5 | At **375 px** wide | No sideways scroll; 16 px margin; boxes 40 px, buttons at least 44 px; the two checkbox and button rows wrap, not overflow |
| M6 | In **dark mode** | Dark surface, light text, visible box borders, section lines and focus ring; the message and note boxes are readable |
| M7 | **Keyboard only** | Tab order follows the page top to bottom; every focus shows a green ring; Show buttons and the checkbox work with Space; Enter in a password box submits |
## L. Sign-in screens, restyled (feat/restyle-auth; not yet clicked through in a browser)

The sign-in, code, forgot-password, reset-password, accept-invitation and authenticator-enrollment screens now use the Calm paper look. Nothing they do changed; look for layout, colour and focus only. Use a synthetic person; for the authenticator screens one who has not enrolled yet (see J).

| # | Do | Expect |
|---|---|---|
| L1 | Open `/login` on a desktop window | A centred card on the pale-green page, serif title "Sign in", labelled Email and Password boxes, a **Show** button beside Password, one solid green **Sign in** button, an underlined green "Forgot your password?" link, the theme button top right |
| L2 | Sign in with a wrong password | A boxed red-edged message in words (not colour alone), the typed email stays, the password box is empty |
| L3 | Sign in as an enrolled person | The code step: one labelled Code box, the "Trust this device" checkbox (large enough to tap), **Continue**, and an underlined "Use a backup code instead" that swaps the box |
| L4 | `/forgot-password`, send, then `/reset-password` with a real emailed link, then `/accept-invitation` with a real invitation | Same card, labelled boxes, one main button each; the "link is on its way", "password was changed" and "not valid" sentences stand alone with an underlined link underneath |
| L5 | Authenticator screens (step 1 password, step 2 code, step 3 backup codes) | Step 1: the install hint is a boxed note. Step 2: the QR code is **black on white with a visible edge**, the note about the same phone is boxed, the setup key is in a tinted monospace box that wraps, Code box below. Step 3: backup codes in a tinted two-column box and one **I have saved them** button |
| L6 | At **375 px** wide, every screen above | No sideways scroll; the card has a 16 px margin; boxes 40 px, buttons and links at least 44 px tall; the QR code about 250 px with its white margin; the setup key wraps instead of overflowing |
| L7 | In **dark mode** (theme button), every screen above | Dark surface, light text, visible box borders and focus ring, readable message boxes and links; **the QR code is still black on white** and scans with a phone |
| L8 | **Keyboard only** | Tab order follows the screen (Email, Password, Show, Sign in, link); each focus is a visible green ring; the Show button changes the box between hidden and visible and Esc/Enter do nothing odd; Enter in a box submits |
## K. The shared confirmation dialog (feat/restyle-dialog; not yet clicked through in a browser)

One in-page dialog replaced the browser's own box in nine places and the Clear notes question. Every row has the same three ways out: **Cancel** (first button, has the focus when it opens), **Esc** (does exactly what Cancel does) and the confirm button. Cancel and Esc must close it and change nothing (no request: check the Network panel); the confirm button closes it and runs the action. Needs the owner, an associate, a client, a pending invitation, an assignment and a generated report (real mode for Clear notes).

| # | Do | Expect |
|---|---|---|
| K1 | Client page, **Delete client** | Dialog "Delete this client?" with "It will disappear for everyone in the practice." Cancel / Esc: client stays, no request. **Delete client** (danger-coloured button): goes to the clients list, client gone |
| K2 | Admin, Users, **Deactivate** on an associate | "Deactivate this person?" Cancel / Esc: still active. **Deactivate**: the person is deactivated. (**Reactivate** asks nothing, as before) |
| K3 | Admin, Users, **Reset authenticator** on an enrolled associate | "Reset this person's authenticator?" with the sign-out and new-phone sentence. Cancel / Esc: no reset. **Reset authenticator**: "Authenticator reset." |
| K4 | Admin, Invitations, **Revoke** on a pending invitation (**Resend** asks nothing) | "Revoke this invitation?" Cancel / Esc: invitation stays pending. **Revoke invitation**: revoked |
| K5 | Admin, Assignments, **End** on a row | "End this assignment?" Cancel / Esc: row stays active. **End assignment**: row marked ended |
| K6 | Admin, Users, change an associate's role to **owner**, press **Change role** | "Make this person an owner?" Cancel / Esc: role unchanged, nothing sent. **Make owner**: role changes |
| K7 | Admin, Users, change an **owner** (a second one) to another role | "Remove this person's owner access?" (heading only). Cancel / Esc: unchanged. **Remove owner access**: role changes |
| K8 | Report page (generated, no unsaved text), **Finalize report** | "Finalize this report?" with "It cannot be edited afterwards." Cancel / Esc: still editable. **Finalize report** (main button, not red): report finalized. With unsaved text in a section the older "unsaved" popup shows first, as before |
| K9 | Admin, Inference endpoint, **Clear** (an endpoint must be set) | "Clear the inference endpoint for this practice?" Cancel / Esc: endpoint stays. **Clear endpoint**: "Endpoint cleared." |
| K10 | (real mode) Report page, notes with text, **Clear notes** | "Clear these notes?" with "The saved notes for this report are deleted. This cannot be undone." **Keep my notes** (first, focused) and Esc: notes stay and the cursor is back on the Clear notes button. **Clear notes**: the box empties and the cursor goes into it |
| K11 | In any row above at **375 px** | The dialog fits with a 16 px margin each side, no sideways scroll, buttons at least 44 px tall, readable text; the page behind does not scroll |
| K12 | In any row above in **dark mode** (theme button) | Dialog is the dark surface with light text and a visible edge; the backdrop dims the page; the destructive button's danger text and border are readable |
| K13 | In any row above with the **keyboard only** | Tab and Shift+Tab stay inside the dialog (never reach the page behind); Enter/Space on the focused button acts; after Cancel or Esc the focus returns to the button you pressed (K10: the Clear notes button) |
| K14 | Leave a dialog open and press the browser's Back, then forward | No dialog is open when you return |

## P. Practice administration screens, restyled (feat/restyle-admin; not yet clicked through in a browser)

The owner's screens: Practice, People, Invite an associate, Client assignments, Inference endpoint. Nothing they do or say changed (the questions their buttons ask are section K). Needs the owner, an associate, a deactivated person, invitations in each state, one assignment and an endpoint set.

| # | Do | Expect |
|---|---|---|
| P1 | Owner opens **Practice** on a desktop window | Serif title, one card with four underlined green links (People, Invite an associate, Client assignments, Inference endpoint) separated by thin lines |
| P2 | **People** | "Back to practice" above the title, an "Invite an associate" link, then one card per person: the name, four labelled facts (Email, Role, Status, Authenticator; label muted, value beside it from 640 px), a thin line, then the actions: **Change role** list and quiet button, red-edged **Deactivate** (or quiet **Reactivate**), quiet **Reset authenticator**. A deactivated person shows an amber **Deactivated** label; you see "(you)" on your own card |
| P3 | **Invite an associate** | A card with a labelled Email box, its help sentence under it, one solid **Invite an associate** button; below, an **Invitations** heading and one card per invitation with its address, a status label with its word (Pending, Expired in amber, Revoked, Accepted), times, and quiet **Resend** / red-edged **Revoke** where they apply; create one and get the boxed "created" note |
| P4 | **Client assignments** | A **Current assignments** card (each row: client and person sentence, "Since ...", quiet **End**) and an **Assign a client** card with two labelled lists and one solid **Assign** |
| P5 | **Inference endpoint** | One card: "Current: ..." in monospace that wraps, a labelled box with the format help under it, solid **Save**, quiet **Clear** (disabled when none is set), and the muted sign-in sentence |
| P6 | Make a request fail (for example Save with a bad address) and one succeed | A boxed red-edged message in words, the typed address stays; a boxed note for success |
| P7 | At **375 px** wide, every screen above | No sideways scroll; 16 px margin; the labelled facts stack; every box, list and button at least 40 px (44 px for buttons and links); button rows wrap |
| P8 | In **dark mode** | Dark cards with visible edges and thin lines, readable status labels (the amber and accent ones too), red-edged buttons readable, boxed notes readable |
| P9 | **Keyboard only** | Tab goes Back link, then each card's controls in reading order; every focus shows a green ring; lists open with the arrow keys; Enter submits |
## N. Clients screens, restyled (feat/restyle-clients; not yet clicked through in a browser)

The clients list, New client and the client page. Nothing they do or say changed. Needs the owner, an associate with an assigned client that has a draft report and an errored one, and an admin with a grant for that client.

| # | Do | Expect |
|---|---|---|
| N1 | Owner opens **Clients** on a desktop window | Serif title "Clients", a solid green **New client** button, one card with a thin line between rows; each row is an underlined green name with ", grade 3" in muted text |
| N2 | Open **New client** | A "Back to clients" link above the title, one card with four labelled boxes (Display name, Date of birth, Grade level, External ID) and one solid **Create client** button; create one with only a name, you land on its page |
| N3 | Client page as the owner | Card with the four boxes and **Save changes**; a **Reports** card with a date link and a small status label per report (the errored one in red text and border, a draft plain); **New report**; below a thin line a red-edged **Delete client** (its question is in section K) |
| N4 | Change a box and **Save changes**; then press it again unchanged | A boxed "Saved." note; then a boxed "Nothing to save." message |
| N5 | Client page as the admin with a grant | A read-only card of four labelled values (label left, value right on a desktop, stacked on a phone), the Reports card without **New report**, no form |
| N6 | Open a client you are not assigned (as the associate) or **New client** as that admin | The ordinary not-found page, nothing about the client |
| N7 | At **375 px** wide, all of the above | No sideways scroll; 16 px margin; rows and links at least 44 px tall; boxes 40 px; the read-only values stack |
| N8 | In **dark mode** | Dark cards with a visible edge and row lines, readable status labels (the error one is still red text and says "error") |
| N9 | **Keyboard only** | Tab goes Back link, New client / the form boxes, Create, report links, New report, Delete client; every focus shows a green ring; Enter in a box submits |
## O. Report page, restyled (feat/restyle-report; not yet clicked through in a browser)

The report page: status line, session notes, the section cards, review prompts, the conflict notice, the working state, download and finalize, and the four older dialogs now on the shared dialog. Nothing they do or say changed. Needs a draft report (real mode, with an endpoint set), a generated one, an errored one and a finalized one, the owner, an associate and an admin with a grant.

| # | Do | Expect |
|---|---|---|
| O1 | Open the draft report as the owner on a desktop window | Serif title "Report", "Back to the client" link, "Status:" with a plain **draft** label, a **Session notes** card, then one card per section with a serif heading, a labelled text box and one solid **Save section**; below each box the quiet text and a **Generate** button; "Show history" is an underlined link-style button |
| O2 | Type in a section box | A red-edged **Unsaved changes** label (words, not colour alone) appears beside the heading, a boxed note at the top lists the section with a link that jumps to its box; typing the text back removes both |
| O3 | Open a section with model text and review flags | A muted "written by the model" line and an accent-edged **review** note with the prompts; saving the section removes the note |
| O4 | Press **Generate** (real mode) | A quiet working panel with a pulsing dot and the words ("Generating...", "you can close this page"), Generate disabled, Save paused with its muted note; when it ends a boxed result line takes the cursor |
| O5 | Cause a save conflict (save the same section in a second browser, then save in the first) | An amber boxed notice with the sentence, an underlined toggle to see theirs, **Save mine** (solid) and **Use theirs instead** (quiet) |
| O6 | Generated report: the bottom card | One card holding **Download Word file** (quiet) and **Finalize report** (solid); status label **generated** |
| O7 | Errored, generating and finalized reports | **error**: red label and a red-edged note; **generating**: amber label and a working panel; **finalized**: accent label, "(finalized <time>)" muted, no Save, no Finalize, the notes card read-only with the finalized sentence |
| O8 | Admin with a grant | Same cards read-only: no Save, no Generate, no notes box, no Download, no Finalize |
| O9 | The four dialogs: Generate with thin notes or edited text or unsaved text elsewhere; **Finalize** with unsaved text; **Download Word file** with unsaved text; click a nav link with unsaved text | Each is the same centred dialog as in K: Cancel-style safe button first, focused and main, Esc does the same, the other choice quiet and second; the unsaved sections are listed in red text with the sentence before them; after the safe choice the cursor lands in the notes box or first unsaved box (finalize and download: the first unsaved box; "Download anyway" leaves focus where it was) |
| O10 | At **375 px** wide, everything above | No sideways scroll; cards have a 16 px page margin; boxes and buttons at least 44 px; dialogs fit with a 16 px margin; button rows wrap |
| O11 | In **dark mode** | Dark cards with visible edges, readable status labels, review (accent edge), warning (amber) and error notes, red unsaved text readable, backdrop dims the page |
| O12 | **Keyboard only** | Tab goes Back link, notes box, each section's box, Save, Generate, Show history, Download, Finalize; every focus shows a green ring; in a dialog Tab never leaves it and Esc is the safe choice |

## Results

First run (owner only, 2026-10-28 to 2026-10-30): see [MANUAL-TEST-RESULTS-2026-10-28.md](MANUAL-TEST-RESULTS-2026-10-28.md). Second run, in progress: see [MANUAL-TEST-RESULTS-2026-11-20.md](MANUAL-TEST-RESULTS-2026-11-20.md). The table below is for the next run; fill it in then.

| Step | Pass / Fail / Skip | What happened (Fail only) |
|---|---|---|
| A1.1 to A1.8 | | |
| A2.1 to A2.3 | | |
| A3.1 to A3.6 | | |
| A4.1 to A4.6 | | |
| A5.1 to A5.5 | | |
| C1.1 to C1.5 | | |
| C2.1 to C2.7 | | |
| D1 to D12 | | |
| B1 to B18 | | |
| E1 to E3 | | |
| F1 to F12 | | |
| G1 to G13 | | |
| H1 to H6 | | |
| I1 to I25 | | |
| J1 to J11 | | |
| P1 to P9 | | |
| N1 to N9 | | |
| O1 to O12 | | |
| M1 to M7 | | |
| L1 to L8 | | |
| K1 to K14 | | |

After the run, hand this table to the supervising session. It reads the audit log from the database (read-only) and checks that each action above left the expected `client.*`, `report.*`, `auth.*` and `authz.denied` rows, and none of them contains client text.
