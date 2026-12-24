-- ═══════════════════════════════════════════════════════════════════════════════
-- Local pack and Maps observations (ADR-0026).
--
-- A table of their own: serp_rankings holds organic positions, and every report,
-- alert, experiment and benchmark reads it as such. A search whose local results
-- were not read has no row here, so a missing row is "not observed", never
-- "absent". Additive: no existing table or view changes.
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE TABLE "local_visibility" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "client_id" uuid NOT NULL REFERENCES "clients"("id"),
  "keyword" varchar(500) NOT NULL,
  "surface" varchar(20) NOT NULL,
  "market_key" varchar(320) NOT NULL,
  "location_name" varchar(255) NOT NULL,
  "language_name" varchar(50) NOT NULL,
  "device" varchar(10) NOT NULL,
  "primary_market" boolean NOT NULL,
  "outcome" varchar(20) NOT NULL,
  "position" integer,
  "matched_listing" jsonb,
  "listings" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "checked_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "local_visibility_surface_check" CHECK ("surface" IN ('local_pack', 'maps')),
  CONSTRAINT "local_visibility_outcome_check"
    CHECK ("outcome" IN ('ranked', 'absent', 'not_shown', 'unconfirmed')),
  -- A position is a ranking, and only a ranking has one.
  CONSTRAINT "local_visibility_position_check"
    CHECK (("outcome" = 'ranked') = ("position" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "idx_local_visibility_latest"
  ON "local_visibility" ("client_id", "surface", "keyword", "market_key", "checked_at");
