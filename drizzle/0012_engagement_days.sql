-- ═══════════════════════════════════════════════════════════════════════════════
-- Engagement rows that say which day they are of (page_engagement).
--
-- A row covered "the last 24 hours" and was labelled with the date the job ran, and
-- every run inserted another one. A retry, a manual trigger and the pull after a
-- release each looked like one more day of evidence, and a rate had no sample size.
--
-- `measured_on` is the complete UTC day a row is of. It is unique per client and
-- page, so reading a day again corrects its row. Rows from before this migration
-- keep it null: a unique index never compares nulls, so they stay as they are.
--
-- The counts are null where nothing was counted. A null is never a 0.
-- ═══════════════════════════════════════════════════════════════════════════════

ALTER TABLE "page_engagement" ADD COLUMN IF NOT EXISTS "measured_on" date;--> statement-breakpoint
ALTER TABLE "page_engagement" ADD COLUMN IF NOT EXISTS "sessions" integer;--> statement-breakpoint
ALTER TABLE "page_engagement" ADD COLUMN IF NOT EXISTS "exits" integer;--> statement-breakpoint
ALTER TABLE "page_engagement" ADD COLUMN IF NOT EXISTS "exits_after_action" integer;--> statement-breakpoint
ALTER TABLE "page_engagement" ADD COLUMN IF NOT EXISTS "cta_clicks" integer;--> statement-breakpoint
ALTER TABLE "page_engagement" ADD COLUMN IF NOT EXISTS "form_attempts" integer;--> statement-breakpoint
ALTER TABLE "page_engagement" ADD COLUMN IF NOT EXISTS "landings" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_page_engagement_client_page_day"
ON "page_engagement" ("client_id", "page_path", "measured_on");
