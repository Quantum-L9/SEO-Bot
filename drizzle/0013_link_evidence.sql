-- ═══════════════════════════════════════════════════════════════════════════════
-- What a link prospect is, what it would link to, and whether it does (link_prospects).
--
-- A prospect held the address of a page and a status. Nothing said whose site it was,
-- which page of the client it fits, why it was kept, or whether a link was ever seen.
-- The provider field the domain was read from does not exist, so exclusion of the
-- client's own site and of sites that already link never happened.
--
-- `referring_domain` is the other site, normalized. It is unique per client. Rows from
-- before this migration keep it null: they were never checked against the client's
-- existing links, and code drafts for no row without it. They stay as they are.
--
-- The link columns are observations of the referring page. `status` is about the
-- prospect and never says that a link exists.
-- ═══════════════════════════════════════════════════════════════════════════════

ALTER TABLE "link_prospects" ADD COLUMN IF NOT EXISTS "referring_domain" varchar(255);--> statement-breakpoint
ALTER TABLE "link_prospects" ADD COLUMN IF NOT EXISTS "target_page" text;--> statement-breakpoint
ALTER TABLE "link_prospects" ADD COLUMN IF NOT EXISTS "qualification" jsonb;--> statement-breakpoint
ALTER TABLE "link_prospects" ADD COLUMN IF NOT EXISTS "drafted_at" timestamp;--> statement-breakpoint
ALTER TABLE "link_prospects" ADD COLUMN IF NOT EXISTS "link_state" varchar(20);--> statement-breakpoint
ALTER TABLE "link_prospects" ADD COLUMN IF NOT EXISTS "link_evidence" jsonb;--> statement-breakpoint
ALTER TABLE "link_prospects" ADD COLUMN IF NOT EXISTS "link_first_seen" timestamp;--> statement-breakpoint
ALTER TABLE "link_prospects" ADD COLUMN IF NOT EXISTS "link_last_seen" timestamp;--> statement-breakpoint
ALTER TABLE "link_prospects" ADD COLUMN IF NOT EXISTS "link_checked_at" timestamp;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_link_prospects_client_referring_domain"
ON "link_prospects" ("client_id", "referring_domain");--> statement-breakpoint

-- The view asked for a status no code has written since the first release, so it was
-- always empty. Same columns, so grants and the view registry are unchanged.
CREATE OR REPLACE VIEW "reporting"."link_prospects_uncontacted" AS
SELECT
  lp.client_id,
  c.name AS client_name,
  c.domain,
  lp.target_url,
  lp.contact_email,
  lp.domain_rating,
  lp.relevance_score,
  lp.tactic,
  lp.status,
  lp.created_at
FROM "public"."link_prospects" lp
JOIN "reporting"."clients_safe" c USING (client_id)
WHERE lp.status IN ('ready', 'needs_email')
  AND lp.referring_domain IS NOT NULL;
