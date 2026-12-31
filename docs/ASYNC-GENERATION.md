# Async report generation: design (plan only, nothing built)

Status: **approved as a plan by Sam, 2026-12-29, with the planner's defaults for the open questions.** Built: slice 1 (this plan, #234, merged); slice 2 (migration 0021, the `jobs` schema, grants, trigger and the `generation_poll` read-limit key; merged, #235, applied to the `dev` database on 2026-12-29); slice 3 (data layer, `lib/db/generation-jobs.ts`, #236), slice 4 (runner, `lib/reports/generation-runner.ts`, #237), slice 5 (routes, the `GENERATION_ASYNC` flag, `API.md`, smoke additions and a real-server run, #238) and slice 6 (the report page polls, #239), merged in that order after Sam's review (check the PRs for what is merged). **Slice 7 (staging proof) is not done:** it needs the staging service recreated and AWS changes that are Sam's; the drill steps are in `docs/RUNBOOK.md`, "Async generation". The flag stays off until then. Each slice below is its own PR. Written by the backend-builder (planning pass), checked against the repo by the supervising agent; the AWS and runtime facts marked "not verified" are still open.

## 1. Why, and the verdict

Generation is synchronous today (`CLAUDE.md`: "v1: synchronous ... v2 (when needed): async via `jobs` table").

Verified in the repo:
- The generate route allows 300 s (`app/api/reports/[id]/sections/[sectionId]/generate/route.ts:15`).
- Real mode budgets 270 s per run and 120 s per call (`lib/reports/generation-limits.ts`); the browser waits 310 s (`lib/reports/generate-call.ts`).
- The route sends no byte until the whole run ends.
- Staging is ECS Express Mode, one task. Express load-balancer settings cannot be changed and the default idle timeout is 60 s (`docs/AWS-STAGING-SETUP.md`, step 10 of the unverified list; PROGRESS decision 22).

So a real-mode run over about 60 s would show the user a failure while the server finished the report anyway.

Not verified: the 60 s figure (no balancer drilled; `docs/RUNBOOK.md` says "unverified"), any per-pass latency on any model path (`generation-limits.ts` calls its numbers an estimate), how the container handles SIGTERM and Fargate's stop timeout, whether a container can reach a `*.ts.net` model.

**Verdict:** async is needed before the first real-mode run through the AWS load balancer. It is not needed for stub mode or laptop-direct dev. Async does not fix the endpoint allow-list: Bedrock or any non-`*.ts.net` host still needs its own migration and Sam's approval.

**Recommended:** a Postgres-backed job, run in-process after the response (`after()`), with polling. No queue service. Behind an env flag; the sync path stays.

**Next-best:** keep the route sync and move to a standard ECS service with the balancer idle timeout raised to about 330 s. Infra only, but the user waits up to 5 minutes on a spinner, a deploy or disconnect loses the run, and Express Mode must be abandoned. Heartbeat bytes on a streamed response fights `jsonOk`/`guardedRoute` and still dies on a deploy.

## 2. Design

### The `jobs` table already exists

Migration 0002 / `lib/db/schema/jobs.ts`: `type`, `status` (queued, running, succeeded, failed), `payload`, `resource_type/id`, `attempts`, `run_at`, `locked_at`, `last_error`. Row-level security is on (0004). `purge_client()` is `SECURITY DEFINER` (0004) and already deletes jobs by resource. No new table: one additive migration extends it.

Columns to add (ids, times and closed codes only; no PHI):
- `type = 'generate_section'`, `resource_type = 'report'`, `resource_id = report id`.
- `section_id`, `base_version`, `replace_edited`, `confirm`, `requested_by_user_id` (composite FK to users in the same organization), `mode` in (`stub`, `real`).
- `config_key` char(64): SHA-256 of endpoint + model_config at enqueue. The worker refuses to run if it changed.
- `heartbeat_at` (the job's lease clock).
- `result_code` in (`generated`, `needs_confirmation_thin`, `needs_confirmation_edited`, `failed`); `failure_code` in the existing `GenerationFailure` list plus `config_changed`, `access_ended`, `interrupted`; `result_version_id`; `missing` (closed `AUDIT_MISSING_FIELDS` list); `sensitive`; `flags` (closed list).
- For `generate_section` rows: CHECK `payload = '{}'` and `last_error is null`, so free text cannot leak in.
- Unique partial index on `(organization_id, resource_id)` where status is queued or running: one active job per report, which is also the duplicate-submit guard.
- A transition trigger (queued → running → succeeded or failed; terminal rows never change) and column-level UPDATE grants for `app_runtime` (no update of org, resource or requester). Revoking DELETE from `app_runtime` is part of this (decision confirmed below).

### Relation to the report status machine

Unchanged: the 0013/0017 trigger, `lib/reports/status.ts`, `reports.status_before_generation`. The job is the request record; `reports.status` stays the lock.
- **Enqueue** (the route) does what `precheckGeneration` does today: visibility, configuration, `reclaimIfStale`, `planSection`, the notes check, rate limit, concurrency cap. It writes the `report.generation_started` audit row and inserts the job in one transaction under the generation lock. The report is untouched (decision 17: claim only after the filter).
- **Run** (the worker, after the response): filter, `claimAtProceed` (the real claim), extract, generate, then `finishGeneration` or `failGeneration`, exactly as now.
- **Thin notes:** the job ends `succeeded` with `result_code = needs_confirmation_thin`, `missing` and `sensitive`; the report is untouched. The user confirms by submitting a new job with `confirm: true`, matching today's two-call contract.
- Stub mode uses the same job, so staging exercises the machinery without a model.

### Lease, limits, audit

- The 360 s report lease (`reports.updated_at`) stays in v1; `reclaimIfStale` and `failGeneration` remain the safety net. A later slice adds a heartbeat so the lease can drop to about 90 s.
- A job `running` with a stale `heartbeat_at` is shown as `failed/interrupted`; the write (job to failed, report back to its prior status) happens only at the next enqueue or run, never on a poll.
- Concurrency (2 per practice) counts active jobs as well as `generating` reports under the same lock. No waiting queue: at the cap, 429 with `Retry-After` 30.
- Per-person (10) and per-practice (30) starts per 10 minutes are unchanged, counted from `report.generation_started` audit rows.
- Audit rows: `generation_started` is written by the route in the enqueue transaction (fail closed: no row, no job). Warned, generated, regenerated and failed are written by the runner with `actorUserId = requested_by_user_id`, no request id and no ip; row names and meaning are unchanged. `lib/audit.ts` gains the allow-listed key `job_id`.

### Notes

Async accepts stored notes only (`report_notes`), never `notes` in the body: a job must not carry content, and the worker cannot see the request's memory. With the flag on, a body with `notes` is a 400 `validation_failed`. To verify in slice 6: the page already saves notes before Generate.

## 3. Where the worker runs (one ECS task, Neon, no queue)

| Option | For | Against | Eligibility |
|---|---|---|---|
| **A. In-process** (`after()` in the same task; the job row is the durable truth) | no new infra or vendor, same image and DB role, RLS applies | dies on deploy or scale-in; shares CPU with web; nothing re-picks a job when the task dies | nothing new |
| B. Second ECS task, polling Postgres (`FOR UPDATE SKIP LOCKED`) | survives web deploys | cross-tenant claim needs a `SECURITY DEFINER` function or new role; Express support for a second service unverified; about $18 a month more | ECS and Fargate are on the eligible list (PROGRESS) |
| C. Managed queue (SQS or similar) | at-least-once delivery | a new service (stop-and-ask); **SQS was not on the AWS eligible list we recorded; unverified, do not assume** | unverified |

**Recommendation: A for v1.** A later move to B changes only who calls `runGenerationJob(jobId)`.

Next's self-hosting doc says `after()` is supported with `next start`; on SIGTERM Next finishes pending callbacks but recommends a 10 to 30 s drain, and a 270 s run does not fit. A deploy mid-job is therefore an accepted loss (section 6). That `maxDuration` does not bound `after()` on a self-hosted container is the planner's reading; verify in a real server.

## 4. How the browser learns the result

`POST` answers `202 {data:{status:"queued", pollAfterSeconds:2}}` under the flag. A new `GET /api/reports/{id}/generation` returns the report's latest job: `status`, `resultCode`, `failureCode`, `sectionId`, `version`, `missing`, `sensitive`, `flags`, `startedAt`.

- Not `GET /state`: it is marked removable (decision 15) and reads versions, not jobs.
- `guardedRoute`, roles owner, associate and admin with a grant, same report-visibility filter, same 404 for everything not visible; no job id in the URL. Built in slice 5: `data` is the closed job view, or `null` when the report never had a job; it also works with the flag off.
- Limit: `countRead` key `generation_poll`, 60 a minute per person (a migration widens the key CHECK, the 0020 pattern; also `READ_LIMIT_KEYS`).
- **No audit row per poll** (extends decision 14).
- Client: poll every 2 s for 30 s, then every 5 s; stop on a terminal status and refetch; after the lease plus a margin show "taking longer than expected, try again".
- Rejected: SSE or streaming (needs heartbeats through a 60 s balancer; the last pass returns validated JSON, not a text stream). A streamed UX stays a separate, later piece.

## 5. Security and tenancy

- `organization_id` NOT NULL on every job; the `tenant_isolation` RLS policy already exists; all access through `tenantDb({organizationId})`. Role is `app_runtime` only: no new login, no BYPASSRLS.
- The worker has no browser session. It builds a session context from `requested_by_user_id` and re-reads that user's role and active flag at run start. A deactivated user, a lost grant, a soft-deleted or finalized report fails closed as `failure_code = access_ended`. `failGeneration` stays visibility-independent so a report is never left `generating`.
- The endpoint is read from the organization row at run time, never from request input, never a default. `config_key` is compared with the enqueue-time value; a mismatch fails with `config_changed` and no model call. **No cloud fallback.** An unset or non-allow-listed endpoint is a 409 before any job is created, as today.
- No PHI in jobs, logs or errors. Notes are read from `report_notes` inside the run and never copied. Errors become closed codes; `last_error` stays null; logs carry one fixed event name plus a code.
- Both routes join `guard-coverage.test.ts`, `lib/api-inventory.test.ts` and `API.md` in the same PR.

## 6. Failure behavior

| Event | What happens | What the user sees |
|---|---|---|
| Task crash or deploy mid-job | job and report stay `running`/`generating` until the lease; the next enqueue or run reclaims (report back to `generated` or `error`, job `failed/interrupted`, failure row) | "running" until the lease, then "didn't finish, try again" (up to 360 s in v1) |
| Model unreachable or invalid output | the runner fails with the existing closed code through `failGeneration` | the same messages as the sync path |
| Duplicate submit, two tabs | the unique partial index refuses the second active job: 409 `conflict` | "already running"; one run, one set of audit rows |
| Cancel | not in v1 (a flag cannot stop a model call in flight; an abort signal might, to be tested) | the user waits or leaves; leaving is safe |
| Retry | user-initiated only: a new submit makes a new job, a new `started` row, counted against the limits. No automatic job retry. Per-call retry inside `lib/ai` stays. A retry re-reads the endpoint; a practice config changed since is a deliberate owner change, never a fallback | a "Try again" button |
| Partial results | nothing stored until all three passes pass and `finishGeneration` commits; the extraction cache (0019) may persist from the extract pass, by design | nothing partial is shown |
| Finalize while running | already refused (409) and the 0013 trigger refuses the step; the runner then fails closed | finalize waits |
| Section edited meanwhile | the `baseVersion` check at claim and finish refuses; `failed/stale` | existing "changed while generating" message |
| Org config changed between enqueue and run | `failed/config_changed`, no model call | "settings changed, try again" |

## 7. Migration and rollout (forward-only, backward-compatible)

1. Migration 0021: additive `jobs` columns, CHECKs, partial unique index, transition trigger, column grants (old code ignores them). A second small migration (or the same file) widens the read-limit key CHECK.
2. Env flag `GENERATION_ASYNC` (`on`/`off`, default off) in `lib/env.ts`, `.env.example` and the RUNBOOK. A global flag is enough with one tenant; a per-practice column (set only by the owner-credential script) waits for tenant 2.
3. The UI reads the status code: 200 is the old shape, 202 means poll. Both supported for one release.
4. Order: migration, code with the flag off, staging deploy, flag on in staging (stub mode), then wherever real mode is first used.
5. Rollback is code only: flip the flag off or re-point the service at the previous task-definition revision. Orphan `running` jobs are closed by reclaim the next time the flag is on; the unique index cannot block a report because reclaim runs first at enqueue.
6. The sync path is removed only after the owner has used async for a while (not in these slices).

## 8. Tests

- Existing suites that change: `generation`, `pipeline`, `regenerate` and `notes` integration tests (both flag states); `lib/reports/generation.test.ts`; `state.test.ts` (must still prove no audit row; the new endpoint gets a sibling); `api-inventory`, `guard-coverage`, `audit` (allow-list `job_id`), `schema`; `generate-call`/`generate-ui` for the 202 shape.
- New integration tests (scratch Neon branch): cross-tenant isolation (org B cannot read, update or enqueue against org A's job or report; the GET gives the same 404 for foreign and missing ids); double-claim race (two simultaneous enqueues give one job and one 409); lease reclaim (stale job and stale report both closed, right return status); fail-closed (failed started-row write means no job; deactivated requester means `access_ended`; changed `config_key` means `config_changed` with no fetch); grants and trigger (`app_runtime` cannot update org or resource columns, move a terminal job, or write `last_error`); `purge_client()` still deletes the jobs of a purged client's reports.
- The worker needs an injectable scheduler: `after()` outside a request scope throws in vitest, so export `runGenerationJob(jobId)` and call it directly. Check this early.
- Smoke (37 checks today): add the new GET (signed-out 401, signed-in 404 for a random id) and keep the flag-off POST path. Smoke has no model.
- **Before "ready" (the 2026-12-02 rule):** `next build` then `next start` with a scripted fake model over HTTP; curl the POST (202), poll to success, a thin-notes run, a duplicate submit, and SIGTERM during a run. Then a staging deploy in stub mode with the flag on, plus drills of the real balancer idle timeout and the Fargate stop timeout.

## 9. Slices

1. This plan and the PROGRESS record (docs only). **Done with this PR.**
2. Migration 0021 + schema + read-limit key (database-builder). M, medium risk. **Stop-and-ask: schema change and grant tightening.**
3. Data layer `lib/db/generation-jobs.ts`: enqueue (shares checks with `precheckGeneration`), claim, finish, fail, job reclaim. L, high risk.
4. Runner `lib/reports/generation-runner.ts` (`runGenerationJob`); `lib/audit.ts` adds `job_id`; three new failure codes. M, high risk.
5. Routes + `API.md` + flag: POST 202 under `GENERATION_ASYNC`, `GET /api/reports/{id}/generation`, guard and inventory tests, smoke additions. M, medium risk. Real-server run required.
6. UI polling (frontend-builder, unstyled first per the two-pass rule). S to M.
7. Staging proof: RUNBOOK section, flag on in staging, SIGTERM and balancer drills (platform-ops). **Stop-and-ask: any change to the ECS service, task definition or stop timeout, and any real model on staging.**
8. Later, optional, each its own plan: heartbeat plus a shorter lease; `cancel_requested_at`; a second-task worker with a `SECURITY DEFINER` claim function (new infra, stop-and-ask).

## 10. Decisions taken (Sam, 2026-12-29: "yes go ahead", planner defaults accepted)

1. Build async now rather than measure first.
2. Worker in the web task (option A) for v1.
3. A global env flag, not a per-practice switch.
4. Async accepts stored notes only.
5. The poll endpoint writes no audit row, with its own limit of 60 a minute (extends decision 14).
6. Revoke DELETE on `jobs` from `app_runtime` and use column-level UPDATE. Checked 2026-12-29: `purge_client()` is `SECURITY DEFINER` (0004), so the purge keeps working. The migration PR re-verifies it and reopens the 2026-10-13 grants assumption (decision 6) explicitly.
7. Losing a run on a deploy is accepted for staging; the heartbeat slice comes before real client data.
8. No cancel in v1.
9. Both stub and real mode go async when the flag is on.
10. Cloud-model cost recording (`costUsd` is literally 0 in `lib/reports/generation.ts`) is out of scope; raise it with the model decision.
11. No new AWS service in option A, so nothing to add to the AWS compliance list; add SQS only if option C is ever chosen.

Slices 2 to 7 are not authorized by this document; each is dispatched separately.
