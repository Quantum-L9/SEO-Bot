-- ═══════════════════════════════════════════════════════════════════════════════
-- Search measurement: Search Console daily performance and referring-domain
-- history.
--
-- Additive: two new tables, nothing existing is altered. Both unique indexes are
-- the ON CONFLICT targets that make their jobs safe to re-run
-- (src/modules/search-measurement/). The jobs ship disabled, so applying this
-- migration changes no behavior by itself.
--
-- The statements are drizzle-kit 0.31 `generate` output for `searchConsoleDaily`
-- and `referringDomainSnapshots` (src/core/database/schema-extensions.ts), taken
-- from the generated diff, as in 0006: drizzle-kit cannot load this repo's ESM
-- schema modules and drizzle/meta holds only the 0000 snapshot, so a direct run
-- re-emits 0001-0006 as well (docs/seo-sql/CONTRACTS.md).
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE TABLE "referring_domain_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" uuid NOT NULL,
	"target" varchar(255) NOT NULL,
	"snapshot_date" date NOT NULL,
	"referring_domains" integer NOT NULL,
	"backlinks" integer,
	"domain_rank" integer,
	"observed_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_console_daily" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" uuid NOT NULL,
	"property" varchar(500) NOT NULL,
	"date" date NOT NULL,
	"dimension" varchar(10) NOT NULL,
	"key" text NOT NULL,
	"key_hash" varchar(64) NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"ctr" double precision NOT NULL,
	"position" double precision NOT NULL,
	"fetched_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "referring_domain_snapshots" ADD CONSTRAINT "referring_domain_snapshots_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_daily" ADD CONSTRAINT "search_console_daily_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_referring_domain_snapshots_client_target_day" ON "referring_domain_snapshots" USING btree ("client_id","target","snapshot_date");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_search_console_daily_client_day_key" ON "search_console_daily" USING btree ("client_id","property","date","dimension","key_hash");
