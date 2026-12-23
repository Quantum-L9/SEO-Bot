-- ═══════════════════════════════════════════════════════════════════════════════
-- Governed-memory columns of action_outcomes.
--
-- src/core/database/schema.ts has declared these three columns since outcome
-- promotion was added, but no migration created them. Drizzle names every
-- declared column in an INSERT, so on a database built from the migrations each
-- action_outcomes insert failed on "memory_record_id".
--
-- IF NOT EXISTS because a database that was repaired by hand already has them;
-- there this migration changes nothing. All three are nullable without a
-- default, so no existing row is rewritten.
-- ═══════════════════════════════════════════════════════════════════════════════

ALTER TABLE "action_outcomes" ADD COLUMN IF NOT EXISTS "memory_record_id" uuid;--> statement-breakpoint
ALTER TABLE "action_outcomes" ADD COLUMN IF NOT EXISTS "memory_promoted_at" timestamp;--> statement-breakpoint
ALTER TABLE "action_outcomes" ADD COLUMN IF NOT EXISTS "memory_promotion_error" text;
