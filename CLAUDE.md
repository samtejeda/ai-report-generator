# CLAUDE.md

Project context for Claude Code. Read this before suggesting code changes.

## What this project is

A multi-tenant SaaS tool that helps school psychologists in private practice generate structured client reports (psychoeducational evaluations as the v1 focus) from their session notes and test data, using a locally-hosted small language model (SLM) for inference, with strict methodology guardrails.

This is a real product with real business intent — not a portfolio piece. The first and currently only tenant is the practice owner (a school psychologist). Architecture is "enterprise SaaS shape with one user today," designed so that onboarding tenant #2 requires no architectural rewrite.

**Core value prop:** school psychologists spend hours on structured report writing; this tool turns that into minutes of editing, while preserving professional judgment, following a specific methodology, and keeping client data in a privacy-preserving architecture.

## Product principles

- **The psychologist is responsible for all clinical judgment and legal content.** The tool helps articulate and structure, never decides.
- **Refusal and uncertainty are features.** The tool flags missing input and refuses to invent details. "[Please provide]" always beats hallucination — especially given these reports feed decisions about children's educational placement.
- **Strengths-based, person-first, non-stigmatizing language.** Default LLM/SLM output skews clinical-pathologizing; the methodology prompt and RAG context actively pull it back.
- **Editability is core UX.** Every section has its own edit and regenerate affordances.
- **The methodology prompt is the actual product IP.** Treat it accordingly — versioned, retrievable, iterated on intensively.
- **Enterprise shape, one user today.** Build multi-tenancy, auth, audit, versioning as if tenant #2 arrives tomorrow. Exercise it on tenant #1 (the practice owner) throughout development.

## Architecture overview

**Cloud layer (standard SaaS):**
- Next.js 16 frontend + backend (API routes, business logic, orchestration)
- Postgres on Neon (data, auth, methodology prompts, reports, audit logs, pgvector for RAG)
- Hosted on AWS (decided by Sam 2026-11-27: Vercel is off the table; staging first, as a container on ECS, synthetic data only; see PROGRESS.md decision 22)

**Model layer (where the model runs is not final; see Open questions):**
- The product is all cloud SaaS. Customers never host or run a model. The model behind it is one of: a cloud LLM, a local SLM on hardware Vista runs, AWS Bedrock, or a rented GPU (Sam, 2026-12-03).
- Today's tested path: Ollama running the SLM stack (filter / worker / heavy models) on hardware Vista runs, reached by the cloud backend over a Tailscale (or Cloudflare Tunnel) encrypted tunnel
- Each organization record holds the endpoint of the model that serves it

**Request flow:**
browser → Next.js frontend → Next.js backend → the organization's inference endpoint (today: over a Tailscale tunnel to Ollama on Vista-run hardware) → response → backend stores and returns → frontend renders.

**Why this shape:**
- All SaaS primitives (accounts, auth, billing, admin, audit) live in the cloud layer where they belong
- Inference sits behind one configurable endpoint. A local SLM on hardware Vista runs has no per-token cost and adds no separate model vendor; a cloud LLM, Bedrock or a rented GPU costs per use and may need its own BAA
- Swapping local SLM for cloud LLM (or vice versa) is a config change on the organization record, not a rewrite

## Three futures the architecture supports

1. **All-cloud SaaS, Vista-run model (today's tested path):** the local SLM runs on hardware Vista operates; the cloud backend routes to it.
2. **All-cloud SaaS, hosted model:** point the organization's endpoint at a cloud LLM, AWS Bedrock or a rented GPU by changing the endpoint config on the organization record. Faster to scale operationally, higher per-request cost, same backend code. A deliberate per-tenant switch, never a silent fallback.
3. **Future cheaper tier, own machine:** a desktop app where one download and install does everything (including running the model locally), after which the user only opens the app, signs in and works, for a lower subscription. Not planned work now. Packaging a standalone installer is also the old "free-software backstop" idea.

The per-organization `inference_endpoint` + `model_config` pattern is what makes all three reachable without a rewrite.

## Tech stack

- **Framework:** Next.js 16 (App Router, Turbopack default), TypeScript end-to-end. Node.js 22+.
- **Styling:** Tailwind + shadcn/ui
- **Database:** Postgres on Neon (use the *pooled* connection string from Next.js). pgvector extension for RAG embeddings.
- **ORM:** Drizzle, with Drizzle migrations from day one — no auto-sync schemas
- **Auth:** self-hosted Better Auth (email + password, scrypt hashing, database sessions, email verification, password reset), running in our own Next.js app against our own Neon database. No third-party auth service: Clerk is out, and Neon Auth (managed Better Auth) is not HIPAA-eligible. Multi-tenant from the start. MFA (authenticator-app TOTP plus one-time backup codes) is required for every role: `requireSession()` refuses a password-only session, and the user is sent to `/account/mfa` to enroll. A device can be trusted for 14 days at the user's choice (the code step is skipped, the password never is). There is no self-service "turn MFA off"; a lost phone and backup codes are recovered by an audited reset: the practice owner resets a colleague inside the app (recent sign-in required: within the last 30 minutes), and an owner who loses everything uses the database-owner-credential script (`scripts/mfa-reset.mjs`, `docs/RUNBOOK.md`).
- **Inference:** Ollama (OpenAI-compatible API at `http://host:11434/v1`) on hardware Vista runs (today's tested path; see Open questions)
- **Tunnel:** Tailscale (free tier for personal use). Never Funnel: Ollama has no authentication (see Open questions)
- **AI SDK:** Vercel AI SDK for streaming (works with Ollama's OpenAI-compatible endpoint)
- **Email:** Resend (transactional only)
- **Hosting:** AWS for the app (container; staging plan in PROGRESS.md), Neon for the DB (Neon versus RDS is still open and is decided before Phase C). A BAA with every vendor that touches client data is required before real client data (the AWS BAA is accepted in AWS Artifact; Neon needs the Scale plan).

## Development phases (laptop + inference evolution)

**Phase A — Dev stub on Sam's 8 GB RAM laptop:**
- Build the full stack with a tiny SLM as a stub for integration testing
- Model: `qwen3:1.7b` at Q4 (~1.5-2 GB RAM), or `gemma3:1b` if tighter
- Ollama runs on the host OS, not in Docker (Docker space is limited to 8 GB; Ollama models live in `~/.ollama/models` on the system drive)
- Purpose: exercise the end-to-end path (UI → cloud backend → tunnel → local SLM → DB → UI). Response quality does not matter in this phase.

**Phase B — Dedicated inference machine** (the current phase is in `PROGRESS.md`):
- A machine (likely the practice owner's) whose purpose is running the real SLM stack
- Model: `qwen3:8b` at Q4 as the worker (~6 GB RAM), with the full three-pass ladder when needed
- Methodology prompt iteration begins here with real synthetic test cases
- Same cloud backend; only the tenant's `inference_endpoint` and `model_config` change

**Phase C — Production for one tenant:**
- Full three-pass ladder + RAG + iterated methodology prompt
- BAAs in place for AWS and Neon (or RDS) and any other vendor touching PHI
- Real (not synthetic) client data flows through the system

## LLM/SLM: model selection

**Today's tested path is a local SLM via Ollama** on hardware Vista runs. A cloud LLM, AWS Bedrock or a rented GPU are options under evaluation (see Open questions); any of them is a deliberate per-tenant configuration, never a silent fallback.

**Dev-stub phase (Sam's laptop):**
- `qwen3:1.7b` (Q4) — primary dev stub; coherent short responses, Spanish+English, ~1.5-2 GB RAM
- `gemma3:1b` (Q4) as fallback if memory is tight

**Production SLM ladder (per the project's SLM spec):**
1. **Filter model** (`qwen3:1.7b` or `gemma3:4b`, Q4): classifies incoming input (which template applies, is input sufficient, flags sensitive content). Milliseconds.
2. **Worker model** (`qwen3:8b`, Q4): handles 90%+ of cases. Extracts structured fields and generates report sections from methodology + RAG context.
3. **Heavy model** (`Qwen3 30B-A3B` MoE, Q4): escalation for edge cases only. MoE gives "memory of a 30B, speed of a 3B."

**Why qwen3:8b as the worker:**
- Strong Spanish and English (important for RI practice context)
- Right size for the sweet-spot (16 GB RAM machine, 6 GB model + context)
- Clean fit for LoRA fine-tuning once methodology stabilizes and real counselor-edited reports accumulate as training data
- Consistent, predictable output — exactly what a methodology-driven product needs

**Design-constraints from SLM-first (handle these in architecture, not by escalating to cloud):**
- Scope each model to one job (don't make the worker also classify)
- Knowledge gaps: inject via RAG, not model memory (methodology, examples, prior sessions)
- Weaker multi-step reasoning: split into sequential narrow prompts/passes
- Long contexts degrade small models: chunk inputs, retrieve only what's relevant
- Hard cases: step up the local ladder (worker → heavy), never out to cloud

**Explicit anti-recommendation: do NOT add a silent cloud LLM fallback.** A fallback that fires 2% of the time is 100% of the compliance burden triggered 2% of the time. It also masks SLM failures that should drive customization-ladder improvements (prompt → few-shot → RAG → LoRA). The cloud-LLM future is a deliberate configuration switch per tenant, not an invisible failover.

**Model config lives in one place:** `lib/ai/models.ts` holds model string constants. Never hardcode model IDs in feature code. Per-tenant overrides live on the organization row.

## LLM call architecture

**v1: synchronous.** Backend route receives input, calls the organization's configured inference endpoint (today an Ollama SLM over the tunnel), returns the response. Fast enough with local inference (~1-5s per section) that async isn't needed yet.

**v2 (when needed): async via `jobs` table.** Only add when sync timing hurts.

**Three-pass pipeline (Phase B+):**
1. Filter — classify template, check input sufficiency, flag sensitive content
2. Extract — pull structured fields from raw notes (observations, test scores, quotes, family context)
3. Generate — write prose sections using methodology prompt + RAG + extracted structured data

**Dev-stub mode (Phase A):** the inference wrapper (`lib/ai/inference.ts`) exposes a `mode` parameter. `stub` runs the tiny model with a single trivial prompt; `real` runs the full pipeline. Env-var toggled. Lets Sam develop features that need "an LLM response" on his laptop without running the full stack.

**Streaming:** Vercel AI SDK over Ollama's OpenAI-compatible streaming endpoint. UX needs it even when local inference is fast — perceived responsiveness.

## RAG (promoted to v1 architecture)

Because SLMs are small, we inject knowledge via RAG rather than relying on model memory. Stored in pgvector on Neon.

**What's indexed:**
- The methodology document (chunked by section)
- Example report input/output pairs
- Per-client prior session notes and prior reports (for continuity across evaluations)
- Any regulation references the methodology relies on (IDEA requirements, state special-ed regs)

**What's retrieved per generation:**
- The relevant methodology sections for the report type being generated
- 2-3 most similar historical examples
- Prior reports/sessions for the same client, if any
- Regulation snippets if the section requires them

**Embeddings:** start with a small local embedding model via Ollama (nomic-embed-text) or an open embedding model — do not call a cloud embedding API.

## Data model

Tenant hierarchy: **Organization (practice) → Users (psychologists, staff) → Clients → Reports**.

All domain tables include `organization_id`, `created_at`, `updated_at`, and `deleted_at` (where applicable).

- **organizations** — the practice. Fields: name, type, state, inference_endpoint, model_config (JSON), data_retention_days, baa_signed_at. v1: exactly one row. `app_runtime` can update only name, type and state; `inference_endpoint` changes only through the owner-only `PUT /api/admin/inference-endpoint` (recent sign-in required: within the last 30 minutes), which calls `set_inference_endpoint()`, and a CHECK constraint accepts only `https://<machine>.<tailnet>.ts.net` (Tailscale first; any other host is a migration). Organizations and the first owner are created by `scripts/bootstrap-owner.mjs`, not by the app.
- **users** — practice owner / associate / admin roles. Belong to one organization. Email is globally unique, lowercase, and `email_verified` is set only by the auth layer. No credential here: the scrypt hash lives in `auth_accounts`. A trigger keeps at least one active owner per practice.
- **auth_accounts / auth_sessions / auth_verifications / auth_rate_limits / auth_two_factors** — Better Auth's tables (password hashes, session tokens, hashed reset tokens and trusted-device records, rate-limit counters, encrypted authenticator secrets and backup codes). No `organization_id`, no RLS: they are reachable only by the `auth_runtime` database role, never by `app_runtime` (migrations 0006, 0008). `users.two_factor_enabled` is writable by `auth_runtime` only. Session `expires_at` is the idle deadline; the absolute cap is enforced from `created_at` in `requireSession()`.
- **clients** — the children/clients being evaluated. `external_id` optional (if the practice has their own ID system). Minimum PII required.
- **client_assignments** — which associate may see which client (client, user, assigned-by; ids only, no PHI). Composite FKs keep it inside one organization; ending an assignment is a soft delete; a client purge removes the rows. The owner sees every client in the practice and needs no row; an associate sees only clients assigned to them, and an admin sees only clients the owner has granted them the same way (Sam, 2026-10-20: a per-client grant is an assignment; an admin with no grant sees nothing). Only the owner creates or ends assignments (`/api/admin/assignments`). The one exception is an associate who creates a client: they are assigned to it in the same transaction (`assignment.created`, method `auto_on_create`), so they never own a client they cannot see. The rule that uses it lives in `lib/db/client-access.ts`.
- **invitations** — an owner's invitation for one person to join the practice as an associate (the only invitable role; a CHECK refuses any other until Sam decides on admins). Ids, an email and times only; the emailed link carries a random 256-bit token and only its SHA-256 is stored. Owner routes under `/api/admin/invitations`; the person accepts through the public `POST /api/invitations/accept`, which calls the `SECURITY DEFINER` function `accept_invitation()` (migration 0016, executable by `auth_runtime` only) to create the user, the credential and the audit rows in one transaction and never a session. `app_runtime` can never delete one or mark one accepted; an accepted or revoked one is final (trigger). An address that already has an account anywhere gets the owner the same answer as a new one, and every unusable link gets one answer, on the accept page itself (a rate-limited, read-only check of the token's hash by `invitation_link_usable()`, migration 0018) as well as at submit.
- **client_history** — longitudinal threads per client: prior evaluations, re-eval cadence (IDEA requires 3-year re-evals), notes between sessions.
- **report_templates** — section structure as `jsonb`. `active_methodology_prompt_id` points at the one active prompt version (composite FK keeps it within the same template and org). v1 scope: psychoeducational evaluation template.
- **methodology_prompts** — *immutable*, versioned. New version = new row; never updated or deleted (DB triggers + grants). Activating a version moves the template's `active_methodology_prompt_id` pointer, so exactly one is active per template. Tracks `created_by` and change `notes`.
- **reports** — references `methodology_prompt_id`, `template_id`, `client_id`. Status: draft | generating | generated | finalized | error. A report is visible exactly when its client is (`lib/db/report-access.ts`); owner and associate create, edit and finalize, an admin with a client grant reads only. Status moves only along draft → generating → generated | error → …, `generated` → `generating` (migration 0017: another section, or a regenerate) and `generated` → `finalized` (finalized is final, no way back), enforced in the app (`lib/reports/status.ts`) and by a trigger (migrations 0013 and 0017). `reports.status_before_generation` (0017; draft, error or generated) is set by that trigger when a report enters `generating` and cleared when it leaves, never by the app; a failed or abandoned generation reads it to send the report back to `generated` (it had content) or to `error`. A first template and a placeholder prompt row come from `scripts/seed-report-template.mjs`. **Generation (dev stub, `POST /api/reports/{id}/sections/{sectionId}/generate`, `lib/reports/generate-section.ts`):** owner or an assigned associate fills one empty prose section; the route reads the practice's own allow-listed `inference_endpoint` (none set means a 409 and nothing happens, never a default or a cloud fallback), calls `lib/ai/inference.ts` in stub mode (one fixed neutral prompt, no client data, no methodology text), checks the answer, and stores it as `ai_generated` version 1 with closed `llm_metadata`; the report goes draft or error → generating → generated, or → error, and is reclaimed after a 360 s lease if its process dies. Limits: 2 running per practice, 10 starts per person and 30 per practice per 10 minutes (counted from `report.generation_started` audit rows). **Regenerate:** on a `generated` report the same route also fills another empty section, or adds a new version above a section that has text (`baseVersion + 1`, `ai_regenerated_section`, nothing overwritten); the request names the version the person saw (`baseVersion`, checked at the precheck, the claim and the finish), a person's own edit is replaced only with `replaceEdited: true`, the model never sees the old text, text on a draft or error report is never regenerated, and a failed or abandoned run returns the report to the status it started from (`generated` stays `generated`). **Real mode** (`INFERENCE_MODE=real`, `lib/reports/generate-pipeline.ts`, the only caller of the pipeline): the same route runs the three passes (filter, extract, generate) from `{notes, confirm?}` in the request body (`notes` is optional: left out, the report's stored notes from `report_notes` below are used, and the body wins when both exist; neither is a 400; `GET`/`PUT`/`DELETE /api/reports/{id}/notes`, owner and assigned associate, `app/api/reports/[id]/notes/route.ts`), with the report's **pinned** methodology version, claiming the report only after the filter; thin notes answer `needs_confirmation` first (nothing generated, status untouched) and go ahead only with `confirm: true`, writing `[Please provide]` for the gaps. Contract in `API.md`; real-mode limits (call 120 s, run 270 s, route 300 s, lease 360 s) are in `lib/reports/generation-limits.ts`.
- **Export (Word):** `GET /api/reports/{id}/export?format=docx` (`lib/db/report-export.ts`, `lib/reports/export-docx.ts`, the only user of the `docx` package) downloads the report as a Word file built from the current text of every section, in order. Owner and assigned associate only (an admin is refused and audited); same visibility as the report read. A report may be exported before it is finalized, and the file then says `DRAFT, not finalized` in its first line and on every page. Section text becomes text runs only (never markup); the file and its name (`report-<id>.docx`) carry no client name. One `report.exported` audit row (report id, role, `format`; never content) is written in the same transaction as the read and before any byte is released, so an export without its record cannot happen. Limit: 20 per person per 10 minutes, counted from those rows (no table). No network at export time; PDF is a later PR.
- **read_limit_counters** — one row per person per limited read and key (`report_state`, migration 0014, `notes_save`, migration 0020, for the notes routes, and `generation_poll`, migration 0021, reserved for the async-generation status poll and not used by any code yet; the key list is a CHECK constraint mirrored by `READ_LIMIT_KEYS`, so a new key needs a migration that replaces it), holding the current database minute and the calls made in it; migration 0014. It backs the per-person limit on `GET /api/reports/{id}/state` (120 a minute) without writing an audit row. Written only by `tenantDb`'s `countRead()` (one atomic upsert); `app_runtime` can select, insert and update the counting columns, never delete. Ids, a closed key and two numbers; no PHI. The state check itself (`lib/db/report-state.ts`) returns status plus per-section version, edit type, time and author display name, no text, and writes **no audit row** by Sam's decision (2026-10-30); it may be reduced or removed later.
- **report_notes** — the psychologist's session notes for one report, and the extraction derived from exactly those notes, so they are never retyped (Sam, 2026-11-25; migration 0019, data functions in `lib/db/report-notes.ts`, routes `GET`/`PUT`/`DELETE /api/reports/{id}/notes`; an autosave limit of 90 per person per minute; audit rows only for the first save and a delete, with the length). One row per report; `content` capped at 20000 characters; `extracted` and `extracted_key` (a SHA-256 of notes + extract prompt version + model, so a change in any of them makes the cache stale) are both null or both set, and a trigger clears them whenever `content` changes. The generate route uses it (`lib/reports/generate-pipeline.ts`, stored notes only, never text sent in the body): a matching key skips the extract pass, a fresh extraction is stored with a compare-and-set on the text, and `llm_metadata.extractCached` records a hit; the extraction is never returned, audited or logged. Raw clinical content: written to this table only, never to `audit_log`, `llm_metadata`, logs or error messages (the data functions replace any database error with a code-only one). Readable and writable by the owner and an associate who may see the report; an admin is refused, even with a client grant. The row is deleted in the same transaction in which its report is finalized or soft-deleted (trigger), a finalized or deleted report accepts none, and a client purge removes the rows through the report cascade; a soft-deleted client keeps its reports' notes until `purge_client()`. `app_runtime` can update only the text, extraction, key and `updated_at`.
- **report_versions** — one row per section edit, insert-only (DB triggers + grants); the current text of a section is its highest `version_number`. A person's save inserts version `baseVersion + 1` (`human_edit`) and is refused when the section moved on; a finalized report accepts no new version. `edit_type`: `ai_generated` | `human_edit` | `ai_regenerated_section`. `llm_metadata` for model/tokens/latency/cost (zero cost for SLM, but still useful for debugging).
- **report_sections** — stable identity of a section within a report (`section_key`, `section_type` prose | structured, `position`). Content lives in `report_versions.content` (`jsonb`, shape chosen by `section_type`).
- **rag_documents** / **rag_chunks** / **rag_embeddings** — pgvector-backed. Scoped by organization.
- **audit_log** — append-only (the app role has SELECT/INSERT only; triggers block UPDATE/DELETE/TRUNCATE for everyone). No foreign keys, so purges never touch it. Indexes on `(organization_id, resource_type, resource_id, created_at)`.
- **jobs** — for async work (design: `docs/ASYNC-GENERATION.md`; no code writes it yet, the sync path is still the only one). Migration 0021 adds the `generate_section` columns: ids, times, numbers and codes from closed lists only (section, base version, requester as a composite FK, mode, a `config_key` hash, heartbeat, result and failure codes, the missing/sensitive/flags of a thin-notes answer). For that type the database refuses a payload other than `{}` and any `last_error`, so no free text or PHI can enter; one queued or running job per report (unique partial index); status moves only queued → running → succeeded | failed (plus queued → failed), a finished job never changes and its request columns are immutable (trigger). `app_runtime` can select and insert, update only the progress and result columns, and **cannot delete**: only `purge_client()` (`SECURITY DEFINER`) deletes jobs, which reopens the 2026-10-13 grants assumption on purpose.

UUIDs throughout, not auto-incrementing integers.

## Methodology prompt structure

Every methodology prompt has these sections:

1. **Role and context** — psychologist is the professional, SLM is the articulation tool.
2. **Methodology** — the practice owner's actual framework for the report type. For psychoeducational evaluations: how observations are structured, how test scores are interpreted, what language conventions apply, what frameworks are used (e.g., CHC theory for cognitive assessment).
3. **Report structure** — section-by-section guidance. For a psychoed eval: Reason for Referral, Background Information, Behavioral Observations, Assessment Results (per instrument), Summary and Impressions, Recommendations.
4. **Constraints and prohibitions** — never invent details; never assign diagnoses the psychologist didn't; never recommend medications; never use stigmatizing terms; flag missing input rather than guessing; mark uncertain interpretations clearly.
5. **Output format** — JSON with one key per section. Each section is `{content, flags}` where `flags` includes `insufficient_input`, `sensitive_content_detected`, `low_confidence_interpretation`, etc.
6. **Examples** — two or three full input → output examples. Highest-leverage part of the prompt for an SLM.

Iteration workflow: practice owner provides 5–10 hand-written reports + corresponding inputs (synthetic or de-identified). Reverse-engineer the prompt from those pairs, generate, compare, mark up, iterate. Expect 50–100 rounds before quality is real.

Every prompt change is a new `methodology_prompts` row with notes on what changed and why.

**Structure the prompt + RAG for stability:** the methodology block is stable (versioned, rarely changed); the per-request context (retrieved examples, extracted fields, client history) changes each call. Keep them in separate sections of the final prompt sent to the SLM.

## Compliance posture

**Primary framework: HIPAA.** The practice is a HIPAA covered entity if the psychologist bills insurance electronically (defaulting to "yes" unless confirmed otherwise). This project is a Business Associate.

**Secondary framework: FERPA.** Some records may also be education records when they go back to schools (e.g., IEEs that end up in a student's cumulative file). HIPAA posture is stricter and covers both — build to HIPAA.

**Hard rules:**
- Phase A/B development uses synthetic data only. No real client data flows through the system until Phase C with BAAs in place.
- Before Phase C: BAA signed with AWS (accepted in AWS Artifact, HIPAA-eligible services only), Neon (Scale plan, if Neon stays), and any other vendor touching PHI. A Vista-run local SLM adds no model vendor to the chain; a cloud LLM, Bedrock or a rented GPU adds one that needs its own BAA (to be confirmed per option).
- Per-organization data isolation enforced at the data layer. Every query filters by `organization_id`, and Postgres row-level security is the second layer underneath.
- Encryption at rest (Neon handles) and in transit (HTTPS everywhere, Tailscale tunnel for backend ↔ SLM is encrypted).
- Hard deletion on request, propagated to all derived data (report versions, RAG embeddings, audit log retention per policy).
- Scrub PHI from error tracking (Sentry config matters — no full request bodies).
- Audit log retention per HIPAA (6 years minimum for most records).
- Get a healthcare-privacy-specialized lawyer to review the first client contract and BAA before Phase C.

**Explicit non-goal:** this product does not try to be HITRUST-certified or SOC2-certified at v1. Those come when enterprise sales demand them.

## Audit logging

Application-level, written explicitly by route handlers. Not an ORM hook or DB trigger.

**Log:**
- Auth events (login, logout, failed login, password change)
- Sensitive reads (viewing client record, viewing report)
- All writes on clients/reports/users/templates
- Exports (PDF/DOCX downloads)
- Admin actions
- SLM generation events (model, tokens, latency — cost is zero but keep the field for consistency)

**Don't log:**
- Client PHI content inside the audit log itself
- Passwords, tokens, API keys (no full request bodies)
- Health-check noise

**Implementation:** small `lib/audit.ts` helper. Called explicitly from each route handler. Append-only at the DB permission level. Audit failure logs to Sentry but doesn't block user action, except exports and deletes, which fail closed (an export is released only after its audit row is written).

## Development sequence

1. **Weeks 1–2 (Phase A on laptop):** Scaffold Next.js 16 + Tailwind + shadcn/ui + Drizzle + Neon. Wire up `qwen3:1.7b` via Ollama on the host. Build the end-to-end dev-stub loop — form → backend → local SLM → DB → UI. Response quality is irrelevant; the plumbing is the point.
2. **Weeks 3–4:** Auth (multi-tenant from the start), org/user/client CRUD, basic report shell, versioning. Still Phase A. Still synthetic data.
3. **Weeks 5–6 (Phase B begins):** Practice owner's inference machine comes online. Swap model config to `qwen3:8b`. Begin methodology prompt iteration with practice owner on psychoeducational evaluation template.
4. **Weeks 7–8:** Three-pass pipeline + RAG for methodology injection. Section-by-section edit, regenerate-this-section, version history, PDF/DOCX export.
5. **Weeks 9–10:** Polish, add Tailscale tunnel for cloud→local path, deploy cloud to AWS and Neon (standard tier, synthetic data only). Practice owner uses it for real work with synthetic cases.
6. **Later (Phase C):** BAA tier upgrades, lawyer review of contracts, then real client data.

## Roles and authorization

Roles (on `users`): **owner** (practice owner, full access in their organization), **associate** (psychologist, access to assigned clients/reports), **admin** (staff, practice administration, no clinical content unless granted). The permission matrix is approved (owner: everything in the practice, including setting `inference_endpoint` through an allow-listed admin action; associate: assigned clients and reports only; admin: users and practice administration, audit log without content, and clinical content only for clients the owner has granted them one by one). Clients are created by the owner and by associates, edited by the owner (any client) and by an associate (assigned clients only), and soft-deleted by the owner only; an admin never writes a client, even with a grant (Sam, 2026-10-21; `lib/auth/permissions.ts`, `lib/db/client-write.ts`). Identity comes only from `requireSession()` (`lib/auth/server.ts`), which returns `{userId, organizationId, role}` read from the database on every request; sessions idle out after 2 hours and end at 12 hours regardless (`lib/auth/config.ts`, both adjustable).

**All permission checks happen server-side only.** The frontend hides things for UX; it never enforces anything.

**Authorization chain (layered gates):**
1. Edge/proxy check (Next.js `proxy`/middleware): redirects unauthenticated users. Convenience only, never the sole gate.
2. Layout-level check: server layout resolves the session and organization; renders nothing for the wrong role.
3. Every page, server action, and route handler re-checks session, role, and organization itself.
4. Data functions enforce ownership inside the query: every query on a multi-tenant table filters by `organization_id` (query-level guard), and by client/report assignment where roles require it.

In code: `proxy.ts` (layer 1, session-cookie presence only) and the one list of public pages and endpoints in `lib/auth/public-surface.ts`; `requireSession()` / `requireRole()` for pages, layouts and server actions and `guardedRoute()` for route handlers (`lib/auth/guard.ts`: own origin on state-changing methods, then session, then role from the database, errors reduced to a fixed 500); the client visibility rule in `lib/db/client-access.ts`. `lib/auth/guard-coverage.test.ts` fails CI when a route, page or `"use server"` file has no guard and is not on the public list. Practice administration lives under `/api/admin/*` (see `API.md`): users (owner and admin; the who-may-change-whom rule is `lib/auth/user-rules.ts`), assignments and the owner's MFA reset (owner only), the inference endpoint (owner only). A `guardedRoute({ fresh: true })` route also needs a sign-in from the last 30 minutes, `FRESH_PASSWORD_SECONDS` in `lib/auth/config.ts` (403 `reauth_required`); the owner-only MFA reset is a narrow `SECURITY DEFINER` database function (`reset_user_mfa`) because `auth_runtime` cannot delete an enrollment.

## API security rules

- Never trust the frontend: re-validate identity, role, organization, and input on the server for every request.
- Broken access control is the top risk: test that user A in org 1 cannot read or write org 2's rows, and that an associate cannot reach clients they aren't assigned.
- Validate the whole business flow, not just single fields (for example, a report can only be finalized from `generated` status).
- Validate responses from external APIs and from the SLM (parse the JSON output against a schema; never pass model output into queries or the DOM unchecked).
- Rate-limit auth endpoints and generation endpoints.
- The client address (rate limits, audit `ip`) is the `x-forwarded-for` entry our own proxy appended, counted from the right by `TRUSTED_PROXY_HOPS` (default 0: header ignored, fail closed); never the first entry, which the caller controls (`lib/auth/client-ip.ts`).
- Server-side input validation (schema validation on every handler).
- Return minimal response data: no password hashes, internal ids you don't need, other tenants' fields.
- SSRF prevention: `inference_endpoint` is set by an admin action only, validated against an allow-list pattern (today only `*.ts.net`; any other host is a migration), never taken from request input.
- Every route and server action is documented in `API.md`; no orphan test routes.
- No debug mode, default credentials, or verbose error bodies in production.

## Project structure

```
app/                 Next.js App Router (server components by default)
lib/ai/              models.ts (model IDs), inference.ts (stub/real modes), pipeline, prompts loader
lib/db/              Drizzle schema, migrations, tenant-scoped query helpers
lib/audit.ts         explicit audit log helper
lib/auth/            session, role checks
components/          UI (shadcn/ui based), one component per file
drizzle/             committed migrations
```

## Dev commands

Node >= 22 (developed on Node 24), npm.

- `npm run dev`: dev server on localhost:3000 (Turbopack).
- `npm run lint` / `npm run typecheck` / `npm test`: ESLint, `next typegen && tsc --noEmit`, Vitest (`npm run test:watch` to watch).
- `npm run build` / `npm start`: production build and server.
- Environment: copy `.env.example` to `.env.local` (or run `neon link` against the dev branch). `lib/env.ts` validates the runtime variables (`DATABASE_URL`, `INFERENCE_MODE`, `OLLAMA_BASE_URL`) at server start, and the auth variables (`AUTH_DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `TRUSTED_PROXY_HOPS`, `EMAIL_TRANSPORT`: `console`, refused in production, or `disabled`, which sends nothing, logs only `mail_not_sent`, is allowed in production and is for synthetic-data demos only until Resend replaces it) the first time auth is used (a separate schema, so a missing one cannot take `/api/health` down) and fails with the variable name, never the value. `process.env` is read only in the files named in `PROCESS_ENV_ALLOWED` in `eslint.config.mjs` (lint-enforced); new configuration goes into the `lib/env.ts` schema and is read through `getEnv()`. `DATABASE_URL_UNPOOLED` (owner credential) is read by `drizzle.config.ts` only and is not in the app schema; a deployed environment holds the runtime variables only. `.env.example` lists every variable with its reader.
- Ollama (host, not Docker): `brew services start ollama`, model `qwen3:1.7b` for the dev stub. For real-mode generation on a laptop the app reaches Ollama through Tailscale and a small forwarder you start by hand: `npm run model:forward` in its own terminal (see `docs/RUNBOOK.md`, "Local model path on a laptop"); without it Generate answers "The model did not answer" (502 in about 1.5 s).
- Database: `npm run db:generate` (new migration from schema changes; `npx drizzle-kit generate --custom --name=<slug>` for hand-written SQL), `npm run db:migrate` (applies to the database in `DATABASE_URL_UNPOOLED`; currently the Neon `dev` branch; its quiet output proves nothing), `npm run db:status` (read-only: one line, `OK` / `MISSING` / `BLOCKED` / `DRIFT` / `UNREADABLE`, says whether that database has every migration in `drizzle/`; prints only a masked endpoint name; `npm run dev` runs it as a warn-only `predev`; run it after every `git pull`, see `docs/RUNBOOK.md`), `npm run db:check` (migration consistency, no DB connection). `npm run smoke` (builds and starts the real server on a free port against the scratch `test` branch and sends real requests; `-- --dev` or `-- --both` also covers `next dev`; run it after any change to auth, a route wrapper, `proxy.ts` or `next.config.ts`; never against `dev`; see `docs/RUNBOOK.md`). Commit the generated files in `drizzle/`. Data access goes through `tenantDb(ctx)` in `lib/db/tenant.ts` (ESLint bans the raw client elsewhere); every call runs in a transaction that sets `app.organization_id`, and Postgres row-level security policies (migration 0004) on every tenant table match against it, so raw SQL without a filter still sees one tenant only and no tenant means no rows. Hard deletion of a client is `purge_client()` only. DB integration tests (`lib/db/integration.test.ts`) run against a scratch Neon branch using `TEST_DATABASE_URL` and `TEST_APP_ROLE_PASSWORD` in the gitignored `.env.test.local`, and skip when those are absent. The app should connect as a login role that is a member of `app_runtime` (see `docs/RUNBOOK.md`).

**Next.js 16 notes:** `AGENTS.md` (written by Next) says this version differs from older training data; read `node_modules/next/dist/docs/` before writing framework code. Cache Components is on, so caching is opt-in via `use cache`. Never use `use cache` on tenant-scoped or PHI data.

## CI and deploy

- CI runs on every PR: lint, typecheck, tests, Drizzle migration check, build.
- A separate `integration` check (required on `main` since 2026-10-27, alongside `checks` and `dependency-review`; four jobs: `integration-scope` decides, `integration-tests` runs the suites, `smoke` builds and starts the real app and runs 40 checks against it, 28 public and 12 signed-in with a synthetic owner and an authenticator code (`npm run smoke`; `next start` on a PR, also `next dev` on the nightly and manual runs), `integration` reports and needs both) runs the database suites and the smoke test against a CI-only Neon project, one short-lived Neon branch per job (two per run; `-smoke` suffix for the second) (`scripts/ci/neon-branch.mjs`; secrets `NEON_API_KEY`, a project-scoped key for that project only, and `NEON_PROJECT_ID`; never a `dev` or `test` branch URL or a personal key; see `docs/RUNBOOK.md`). The branch is deleted at the end of every run (also on failure or cancel) and an hourly sweep removes leftovers (Neon's own expiry is requested but not confirmed to work), so runs of different PRs go in parallel and a new push to the same PR cancels its older run. Every run first resets its branch (drops the `public` and `drizzle` schemas and the `app_runtime*`/`auth_runtime*` roles, refusing any host but its own branch's), then applies the branch's migrations and verifies them. Roles created by migrations or suites must follow that naming. A missing secret fails the job; fork and Dependabot PRs skip it. A PR that changes only `*.md`, `docs/` or `audit-prompts/` takes a fast path: `integration` passes in seconds without running the suites (`scripts/ci/changed-scope.mjs`). The suites and the smoke test do not run on a push to `main`; a nightly full run on `main` opens an issue when it fails. The required `checks` job holds no secrets. The container image (`Dockerfile`, standalone output, non-root, no setting or secret baked in) is built, audited and run against the full smoke test by the separate, non-required `image` workflow on a PR that touches what goes into it (`docs/RUNBOOK.md`, "Container image"); nothing is pushed or deployed yet.
- `main` is branch-protected on the checks job; there is no automatic deploy. The AWS staging deploy is a manual GitHub Actions run (`deploy-staging`, `mode` `push_only` or `deploy`, from `main` only, behind the `staging` environment and an OIDC role; `rollback-staging` to go back), never an auto-deploy of `main`; the job that holds the AWS credential never runs `npm`, and the code that runs `npm` never holds it (`docs/RUNBOOK.md`, "Deploy to AWS staging, and roll back"; not yet run against AWS).
- Migrations are forward-only and backward-compatible with the previous deploy. Rollback reverts code, not schema.
- Standard AWS and Neon tiers with synthetic data only until the Phase C BAAs are in place.

## Working method and project docs

- `ORCHESTRATION.md`: how work is done (branches, plan mode, two-pass UI, stop-and-ask triggers).
- `PROGRESS.md`: source of truth for state, decisions, open questions, pre-launch checklist.
- `audit-prompts/`: 15 pass/fail checklists that define done per domain.
- `.claude/agents/`: seven builder agents plus `supervising-agent.md`.
- `design/` and `DESIGN.md`: design system (not yet chosen; see PROGRESS.md).
- `API.md`: inventory of every endpoint and server action.
- `docs/RUNBOOK.md`: failure scenarios, rollback, backup drills.
- `docs/COSTS.md`: prices, what drives them, what is verified and what is a guess; update it when a real price or bill turns up.

## Conventions

- **Naming:** snake_case in DB columns, camelCase in TS. Drizzle handles the mapping.
- **Server vs client components:** default to server. Client only when interactivity demands it.
- **Secrets:** environment variables only, never committed. Separate keys per environment.
- **Errors:** structured logging via Sentry, configured to scrub PHI. Application logs ≠ audit logs; keep separate.
- **Migrations:** every schema change is a Drizzle migration committed to the repo. No `db push` against shared databases.
- **Tests:** add when something has been bug-bitten twice or has tricky edge cases (auth, multi-tenancy enforcement, methodology prompt regression, tunnel reconnection). Don't aim for coverage targets early.
- **Model config:** all model IDs in `lib/ai/models.ts`. Per-tenant overrides on the organization row.
- **Terminology:** "client" (not "student" or "patient"). "Practice" (not "school" or "district"). "Psychologist" or "psych" (not "counselor") where it refers to the user role.

## What not to do

- Don't query without `organization_id` filter on multi-tenant tables. Add a query-level guard.
- Don't store client PHI you don't strictly need.
- Don't use the direct (unpooled) Neon connection string in serverless code.
- Don't hardcode the methodology prompt in TS files — it lives in `methodology_prompts` table.
- Don't hardcode model IDs in feature code — they live in `lib/ai/models.ts`.
- Don't overwrite `report_versions` rows; always insert new ones.
- Don't add a silent cloud LLM fallback (see the LLM selection section for why).
- Don't log full request bodies in error tracking.
- Don't run Ollama inside Docker on the dev laptop (host it, Docker space is limited).
- The GitHub repo is public: never commit methodology prompt text, the practice owner's example reports, or any client-derived data. They live in the database and local files only.
- Don't skip the dev-stub mode — Phase A productivity depends on not running real inference for every feature test.
- Don't downgrade multi-tenancy to "one user, we can add org_id later." The "one user today, enterprise shape" principle is load-bearing.

## Open questions / decisions deferred

- ~~NextAuth vs Clerk vs Supabase Auth~~ Decided: self-hosted Better Auth (see PROGRESS.md for the reasoning).
- **Product shape (Sam, 2026-12-03):** all cloud SaaS; customers never run a model. Inference is one of: a cloud LLM, a Vista-run local SLM (own hardware, reached over the internet), AWS Bedrock, or a rented GPU. Running the model on the customer's own machine is only a possible future cheaper tier, as a desktop app (one install, then sign in and work).
- **Local SLM versus another inference path is not final (Sam, 2026-12-03).** The local model is what is being tested now; the methodology is not written yet, and what works best is still to be found out, so nothing in this file about the local model is a settled long-term decision. **How a cloud container would reach a practice's model is an option under evaluation, not a decision:** (a) a Tailscale sidecar in the container (end-to-end encrypted, no change to the allow-listed `*.ts.net` endpoint; unverified on Fargate and Express Mode; whether Tailscale's personal plan covers a company is unanswered), (b) Cloudflare Tunnel (needs a migration of the endpoint allow-list; Cloudflare would see prompts in plaintext and a BAA is unverified), (c) a cloud-hosted model as a deliberate per-tenant switch, never a silent fallback. Never Funnel: Ollama has no authentication. A first experiment of (a) runs on the laptop before any cloud work; see PROGRESS.md.
- Stripe billing integration timing — not v1
- PDF/DOCX export library choice — pick when export work begins (likely a Node library server-side)
- Tailscale vs Cloudflare Tunnel for the backend-to-SLM path — Tailscale first unless a specific need emerges
- Which embedding model for RAG — start with `nomic-embed-text` via Ollama; validate on real retrieval
- Specific scope confirmation: psychoeducational evaluations as v1 is the default assumption; practice owner may redirect to a different report type
- Confirm the practice bills insurance electronically (confirms HIPAA covered-entity status)
- Phase C hosting migration path if the standard AWS and Neon tiers don't support a BAA at acceptable cost
