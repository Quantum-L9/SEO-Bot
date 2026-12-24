-- ═══════════════════════════════════════════════════════════════════════════════
-- Vitals readings that say what they are of (web_vitals).
--
-- A row held values and a source, and nothing said whether they were of a page or
-- the whole site, one lab run or many visits, or over which days. Readers mixed
-- them. These columns record it. All are nullable or have a constant default, so
-- no table is rewritten and code from before this migration keeps inserting.
--
-- Existing rows are labelled only where the source settles it: PageSpeed measured
-- the home page, CrUX measured the origin at the 75th percentile. An existing
-- `rum` row was an average filed under "mobile" whatever the device, so it stays
-- unlabelled (scope and percentile null), and every reader leaves it out.
-- ═══════════════════════════════════════════════════════════════════════════════

ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "status" varchar(20) DEFAULT 'measured' NOT NULL;--> statement-breakpoint
ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "status_reason" varchar(60);--> statement-breakpoint
ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "scope" varchar(10);--> statement-breakpoint
ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "percentile" integer;--> statement-breakpoint
ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "tbt" real;--> statement-breakpoint
ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "samples" jsonb;--> statement-breakpoint
ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "window_start" timestamp;--> statement-breakpoint
ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "window_end" timestamp;--> statement-breakpoint
ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "causes" jsonb;--> statement-breakpoint
ALTER TABLE "web_vitals" ADD COLUMN IF NOT EXISTS "release_contract_id" text;--> statement-breakpoint

UPDATE "web_vitals" SET "scope" = 'page' WHERE "source" = 'psi' AND "scope" IS NULL;--> statement-breakpoint
UPDATE "web_vitals" SET "scope" = 'origin', "percentile" = 75 WHERE "source" = 'crux' AND "scope" IS NULL;--> statement-breakpoint

-- ─── Page experience (vitals × engagement) ────────────────────────────────────
-- Engagement is one page's, so only readings of a page join it: never the origin's
-- row, whose address looks like the home page's. Where visitors measured the page,
-- their 75th percentile outranks a lab run; the `source` column says which it is.
-- Same columns as migration 0002, so grants and the view registry are unchanged.
CREATE OR REPLACE VIEW "reporting"."page_experience_risks" AS
WITH latest_vitals AS (
  SELECT *
  FROM (
    SELECT
      wv.client_id,
      "reporting"."path_from_url"(wv.url) AS page_path,
      COALESCE(wv.device, 'mobile') AS device,
      wv.source,
      wv.lcp,
      wv.inp,
      wv.cls,
      wv.rating,
      wv.measured_at,
      row_number() OVER (
        PARTITION BY wv.client_id, "reporting"."path_from_url"(wv.url), COALESCE(wv.device, 'mobile')
        ORDER BY
          (wv.measured_at >= now() - interval '7 days') DESC,
          CASE wv.source WHEN 'rum' THEN 0 WHEN 'crux' THEN 1 ELSE 2 END,
          wv.measured_at DESC
      ) AS rn
    FROM "public"."web_vitals" wv
    WHERE wv.status = 'measured'
      AND wv.scope = 'page'
      AND wv.lcp IS NOT NULL
  ) x
  WHERE x.rn = 1
),
latest_engagement AS (
  SELECT *
  FROM (
    SELECT
      pe.client_id,
      pe.page_path,
      pe.period,
      pe.exit_rate,
      pe.bounce_rate,
      pe.avg_time_on_page,
      pe.avg_scroll_depth,
      pe.unique_visitors,
      pe.total_pageviews,
      pe.computed_at,
      row_number() OVER (
        PARTITION BY pe.client_id, pe.page_path, pe.period
        ORDER BY pe.computed_at DESC
      ) AS rn
    FROM "public"."page_engagement" pe
  ) x
  WHERE x.rn = 1
)
SELECT
  c.client_id,
  c.name AS client_name,
  c.domain,
  e.page_path,
  e.period,
  e.exit_rate,
  e.bounce_rate,
  e.avg_time_on_page,
  e.avg_scroll_depth,
  e.unique_visitors,
  e.total_pageviews,
  v.device,
  v.source,
  v.lcp,
  v.inp,
  v.cls,
  v.rating,
  v.measured_at,
  e.computed_at,
  CASE
    WHEN e.exit_rate >= 0.70 AND v.lcp >= 2500 THEN 'critical'
    WHEN e.exit_rate >= 0.50 AND v.lcp >= 2500 THEN 'high'
    WHEN v.lcp >= 2500 OR e.exit_rate >= 0.50 THEN 'medium'
    ELSE 'low'
  END AS risk_level
FROM latest_engagement e
JOIN latest_vitals v
  ON v.client_id = e.client_id
 AND v.page_path = e.page_path
JOIN "reporting"."clients_safe" c
  ON c.client_id = e.client_id;
--> statement-breakpoint

-- ─── Per-client month inputs of the portfolio benchmark ───────────────────────
-- The benchmark averaged every stored LCP: lab and field, phone and desktop. A
-- client's figure then depended on which sources answered for it. The phone lab
-- run is the one reading every client has, so it is the one that is compared.
-- Everything else is migration 0009's text.
CREATE OR REPLACE VIEW "reporting"."client_period_metrics" AS
WITH market_checks AS (
  SELECT
    client_id,
    date_trunc('month', checked_at)::date AS period,
    checked_at,
    position,
    primary_market,
    COALESCE(market_key, 'united states|english|desktop') AS market_key
  FROM "public"."serp_rankings"
),
primary_markets AS (
  SELECT DISTINCT ON (client_id, period) client_id, period, market_key
  FROM market_checks
  WHERE primary_market IS NOT FALSE
  ORDER BY client_id, period, checked_at DESC
),
positions AS (
  SELECT
    mc.client_id,
    mc.period,
    avg(mc.position)::numeric AS avg_position
  FROM market_checks mc
  JOIN primary_markets pm USING (client_id, period, market_key)
  WHERE mc.position IS NOT NULL
  GROUP BY 1, 2
),
vitals AS (
  SELECT
    client_id,
    date_trunc('month', measured_at)::date AS period,
    avg(lcp)::numeric AS avg_lcp
  FROM "public"."web_vitals"
  WHERE lcp IS NOT NULL
    AND status = 'measured'
    AND source = 'psi'
    AND COALESCE(device, 'mobile') = 'mobile'
  GROUP BY 1, 2
),
engagement AS (
  SELECT
    client_id,
    date_trunc('month', computed_at)::date AS period,
    avg(exit_rate)::numeric AS avg_exit_rate
  FROM "public"."page_engagement"
  WHERE exit_rate IS NOT NULL
  GROUP BY 1, 2
),
citations AS (
  SELECT
    client_id,
    date_trunc('month', checked_at)::date AS period,
    (100.0 * count(*) FILTER (WHERE cited) / NULLIF(count(*), 0))::numeric AS citation_rate_pct
  FROM "public"."aeo_citations"
  GROUP BY 1, 2
),
-- A client contributes to a cohort if it has ANY of the four metrics that month
-- (0004: intersecting would silently shrink every cohort).
cohort_keys AS (
  SELECT client_id, period FROM positions
  UNION
  SELECT client_id, period FROM vitals
  UNION
  SELECT client_id, period FROM engagement
  UNION
  SELECT client_id, period FROM citations
)
SELECT
  k.client_id,
  k.period,
  COALESCE(NULLIF(btrim(lower(c.industry)), ''), 'unknown') AS industry,
  COALESCE(NULLIF(btrim(lower(c.country)), ''), 'unknown') AS country,
  COALESCE(NULLIF(btrim(lower(c.state)), ''), 'unknown') AS state,
  p.avg_position,
  v.avg_lcp,
  e.avg_exit_rate,
  ct.citation_rate_pct
FROM cohort_keys k
JOIN "reporting"."clients_safe" c USING (client_id)
LEFT JOIN positions p ON p.client_id = k.client_id AND p.period = k.period
LEFT JOIN vitals v ON v.client_id = k.client_id AND v.period = k.period
LEFT JOIN engagement e ON e.client_id = k.client_id AND e.period = k.period
LEFT JOIN citations ct ON ct.client_id = k.client_id AND ct.period = k.period;
