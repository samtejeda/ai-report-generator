-- Async report generation, slice 2 of 7 (docs/ASYNC-GENERATION.md, sections 2, 5, 7 and 10; Sam approved the
-- design and this slice on 2026-12-29). The `jobs` table already exists (0002); this migration extends it and
-- widens one other CHECK. Nothing runs on it yet: no code in this PR reads or writes a generate_section row.
--
-- What is generated (drizzle-kit): the new nullable columns, the composite FK to users, the covering index,
-- the one-active-job unique partial index and the CHECKs. What is hand-written (the end of this file): the
-- read_limit_counters key swap (the 0020 pattern), two triggers and the grant change.
--
--   1. Columns hold ids, times, numbers and codes from closed lists, never client content. For a
--      generate_section row the database refuses a non-empty payload and any last_error, so no free text can
--      enter (CHECKs jobs_generate_no_free_text, _request_present, _result_shape).
--   2. One active (queued or running) generation per report: unique partial index jobs_one_active_generation_uq.
--      It is also the duplicate-submit guard; a new job is allowed once the earlier one is succeeded or failed.
--   3. Status moves only queued -> running -> succeeded | failed, plus queued -> failed (a job whose runner
--      never started must still be closeable, or the unique index would block the report forever). A
--      finished job never changes. The request columns are immutable once the row exists (trigger).
--   4. GRANTS CHANGE (reopens the 2026-10-13 grants assumption, PROGRESS decision 6): app_runtime loses DELETE
--      and table-wide UPDATE on jobs. It keeps SELECT and INSERT and gets UPDATE on the progress and result
--      columns only (never organization_id, resource, requester, request columns, payload or last_error).
--      Checked before writing this: purge_client() is SECURITY DEFINER (0004, owner privileges, unaffected by
--      the revoke) and is the only code that deletes jobs; nothing in lib, scripts, app or the tests deletes
--      or updates jobs as app_runtime.
--   5. read_limit_counters accepts a third key, `generation_poll` (the status poll of the new endpoint). The
--      new list is a superset, so no stored row can violate it and the previous deploy (which writes only
--      'report_state' and 'notes_save') is unaffected. No code uses the key yet.
--
-- Additive and backward-compatible with the previous deploy: every new column is nullable, every new CHECK
-- passes for a generic job row (a bare insert with only a type still works), and the old code never touches
-- jobs. Forward-only: nothing existing is dropped or rewritten except the one CHECK swap in item 5.

-- Item 5. The drop and the add run in one transaction (the migrator's), so no insert slips in between.
ALTER TABLE "read_limit_counters" DROP CONSTRAINT "read_limit_counters_key_valid";--> statement-breakpoint
ALTER TABLE "read_limit_counters" ADD CONSTRAINT "read_limit_counters_key_valid" CHECK ("read_limit_counters"."key" in ('report_state', 'notes_save', 'generation_poll')) NOT VALID;--> statement-breakpoint
ALTER TABLE "read_limit_counters" VALIDATE CONSTRAINT "read_limit_counters_key_valid";--> statement-breakpoint

ALTER TABLE "jobs" ADD COLUMN "section_id" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "base_version" integer;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "replace_edited" boolean;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "confirm" boolean;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "requested_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "mode" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "config_key" char(64);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "heartbeat_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "result_code" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "result_version_id" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "missing" text[];--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "sensitive" boolean;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "flags" text[];--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_requested_by_fk" FOREIGN KEY ("organization_id","requested_by_user_id") REFERENCES "public"."users"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "jobs_org_requested_by_idx" ON "jobs" USING btree ("organization_id","requested_by_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_one_active_generation_uq" ON "jobs" USING btree ("organization_id","resource_id") WHERE "jobs"."type" = 'generate_section' and "jobs"."status" in ('queued', 'running');--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_mode_valid" CHECK ("jobs"."mode" is null or "jobs"."mode" in ('stub', 'real'));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_result_code_valid" CHECK ("jobs"."result_code" is null or "jobs"."result_code" in ('generated', 'needs_confirmation_thin', 'needs_confirmation_edited', 'failed'));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_failure_code_valid" CHECK ("jobs"."failure_code" is null or "jobs"."failure_code" in ('unreachable', 'timeout', 'bad_response', 'invalid_output', 'invalid_config', 'not_implemented', 'stale', 'internal', 'config_changed', 'access_ended', 'interrupted'));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_base_version_range" CHECK ("jobs"."base_version" is null or ("jobs"."base_version" >= 0 and "jobs"."base_version" <= 1000000));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_config_key_shape" CHECK ("jobs"."config_key" is null or "jobs"."config_key" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_missing_valid" CHECK ("jobs"."missing" is null or (cardinality("jobs"."missing") <= 4 and "jobs"."missing" <@ array['observations', 'test_scores', 'quotes', 'family_context']::text[]));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_flags_valid" CHECK ("jobs"."flags" is null or (cardinality("jobs"."flags") <= 3 and "jobs"."flags" <@ array['insufficient_input', 'sensitive_content_detected', 'low_confidence_interpretation']::text[]));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_generate_no_free_text" CHECK ("jobs"."type" <> 'generate_section' or ("jobs"."payload" = '{}'::jsonb and "jobs"."last_error" is null));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_generate_request_present" CHECK ("jobs"."type" <> 'generate_section' or ("jobs"."resource_type" = 'report' and "jobs"."resource_id" is not null and "jobs"."section_id" is not null and "jobs"."base_version" is not null and "jobs"."replace_edited" is not null and "jobs"."confirm" is not null and "jobs"."requested_by_user_id" is not null and "jobs"."mode" is not null and "jobs"."config_key" is not null));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_generate_result_shape" CHECK ("jobs"."type" <> 'generate_section' or (
        ("jobs"."status" in ('queued', 'running') and "jobs"."result_code" is null and "jobs"."failure_code" is null and "jobs"."result_version_id" is null and "jobs"."missing" is null and "jobs"."sensitive" is null and "jobs"."flags" is null and ("jobs"."status" <> 'running' or "jobs"."heartbeat_at" is not null))
        or ("jobs"."status" = 'succeeded' and "jobs"."result_code" in ('generated', 'needs_confirmation_thin', 'needs_confirmation_edited') and "jobs"."failure_code" is null and (("jobs"."result_code" = 'generated') = ("jobs"."result_version_id" is not null)))
        or ("jobs"."status" = 'failed' and "jobs"."result_code" = 'failed' and "jobs"."failure_code" is not null and "jobs"."result_version_id" is null and "jobs"."missing" is null and "jobs"."sensitive" is null and "jobs"."flags" is null)
      ));

-- Hand-written from here: triggers and grants.

-- A new generation job starts queued (never born finished), and its report and section exist in its own
-- practice: resource_id and section_id carry no FK, so this is the cross-tenant link check. Runs as the
-- caller; under row-level security the caller sees only its own practice's rows, so a foreign id finds nothing.
CREATE FUNCTION jobs_enforce_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.type = 'generate_section' THEN
    IF NEW.status <> 'queued' THEN
      RAISE EXCEPTION 'a new generation job starts queued'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM report_sections s
      WHERE s.organization_id = NEW.organization_id AND s.report_id = NEW.resource_id AND s.id = NEW.section_id
    ) THEN
      RAISE EXCEPTION 'a generation job needs a section of a report in its own practice'
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER jobs_enforce_insert BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_enforce_insert();--> statement-breakpoint

-- Fires for every role, including the table owner. organization_id is already immutable (jobs_forbid_org_change, 0003).
CREATE FUNCTION jobs_enforce_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.status IN ('succeeded', 'failed') THEN
    RAISE EXCEPTION 'a finished job never changes'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.type IS DISTINCT FROM OLD.type
     OR NEW.resource_type IS DISTINCT FROM OLD.resource_type
     OR NEW.resource_id IS DISTINCT FROM OLD.resource_id
     OR NEW.section_id IS DISTINCT FROM OLD.section_id
     OR NEW.base_version IS DISTINCT FROM OLD.base_version
     OR NEW.replace_edited IS DISTINCT FROM OLD.replace_edited
     OR NEW.confirm IS DISTINCT FROM OLD.confirm
     OR NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id
     OR NEW.mode IS DISTINCT FROM OLD.mode
     OR NEW.config_key IS DISTINCT FROM OLD.config_key THEN
    RAISE EXCEPTION 'the request of a job never changes'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND (OLD.status, NEW.status) NOT IN (
       ('queued', 'running'),
       ('queued', 'failed'),
       ('running', 'succeeded'),
       ('running', 'failed')
     ) THEN
    RAISE EXCEPTION 'job status cannot change from % to %', OLD.status, NEW.status
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER jobs_enforce_update BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_enforce_update();--> statement-breakpoint

-- Grants (item 4). The column list is the progress and result columns; run_at is left out because nothing
-- reschedules a job (no automatic retry); a later migration can add it.
REVOKE DELETE, UPDATE ON jobs FROM app_runtime;--> statement-breakpoint
GRANT UPDATE (status, attempts, locked_at, heartbeat_at, result_code, failure_code, result_version_id, missing, sensitive, flags, updated_at) ON jobs TO app_runtime;
