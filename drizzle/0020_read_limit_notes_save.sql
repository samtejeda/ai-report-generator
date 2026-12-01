-- Second counted key for read_limit_counters: `notes_save` (per-person saves of a report's session
-- notes). The key list is a CHECK, so widening it replaces that constraint. Hand-written;
-- drizzle-kit does not generate a constraint swap.
--
-- Forward-only and backward-compatible: the new list is a superset of the old one, so no existing
-- row can violate it, and the previous deploy (which only writes 'report_state') is unaffected.
-- No grant, policy, trigger or column changes. The drop and the add run in one transaction (the
-- migrator's), so no insert can slip in between with no key check in place.
ALTER TABLE "read_limit_counters" DROP CONSTRAINT "read_limit_counters_key_valid";
--> statement-breakpoint
-- NOT VALID then VALIDATE: the add itself scans nothing; the validation (which cannot fail, every
-- stored key is 'report_state') takes only a lock that lets reads and writes continue.
ALTER TABLE "read_limit_counters" ADD CONSTRAINT "read_limit_counters_key_valid" CHECK ("read_limit_counters"."key" in ('report_state', 'notes_save')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "read_limit_counters" VALIDATE CONSTRAINT "read_limit_counters_key_valid";
