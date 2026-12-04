-- ═══════════════════════════════════════════════════════════════════════════════
-- Search submission receipts (campaign 10, ADR-0020)
--
-- Append-only: one row per search-engine call (live, dry run, skipped, failed).
-- No code path updates or deletes a row. Deduplication reads the latest live
-- `submitted` row per (client, engine, url), served by the index below.
--
-- The statements are drizzle-kit 0.28 `generate` output for
-- `searchSubmissionReceipts` (src/core/database/schema-extensions.ts), taken
-- from the generated diff. drizzle-kit cannot load this repo's ESM schema
-- modules (`./schema.js` imports), and drizzle/meta holds only the 0000
-- snapshot, so a direct run re-emits 0001–0005 as well; only this table's
-- statements are kept (docs/seo-sql/CONTRACTS.md).
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS "search_submission_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" uuid NOT NULL,
	"engine" varchar(40) NOT NULL,
	"outcome" varchar(20) NOT NULL,
	"dry_run" boolean NOT NULL,
	"urls" jsonb NOT NULL,
	"response_status" integer,
	"error" text,
	"verification" jsonb NOT NULL,
	"created_at" timestamp NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "search_submission_receipts" ADD CONSTRAINT "search_submission_receipts_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_search_submission_receipts_client_engine_created" ON "search_submission_receipts" USING btree ("client_id","engine","created_at");
