-- ═══════════════════════════════════════════════════════════════════════════════
-- The search market of every ranking (ADR-0023).
--
-- A position is only comparable with one read in the same place, language and
-- device. Until now nothing stored where a ranking was read, so the first client
-- measured in two markets would have had them compared, averaged and alerted on
-- as one series.
--
-- Additive: the columns are nullable and no existing row is rewritten. A row
-- without a market key is United States, English, desktop. That is not a guess:
-- the only writer of serp_rankings in the full history of main never sent
-- anything else. The views below state it as the COALESCE default.
--
-- The views gain columns at their end only. The materialized view has to be
-- rebuilt, because its unique index must tell markets apart: with two markets the
-- old index would make every refresh fail.
-- ═══════════════════════════════════════════════════════════════════════════════

ALTER TABLE "serp_rankings" ADD COLUMN IF NOT EXISTS "market_key" varchar(320);--> statement-breakpoint
ALTER TABLE "serp_rankings" ADD COLUMN IF NOT EXISTS "location_name" varchar(255);--> statement-breakpoint
ALTER TABLE "serp_rankings" ADD COLUMN IF NOT EXISTS "language_name" varchar(50);--> statement-breakpoint
ALTER TABLE "serp_rankings" ADD COLUMN IF NOT EXISTS "primary_market" boolean;--> statement-breakpoint
ALTER TABLE "competitor_snapshots" ADD COLUMN IF NOT EXISTS "market_key" varchar(320);--> statement-breakpoint
ALTER TABLE "competitor_snapshots" ADD COLUMN IF NOT EXISTS "location_name" varchar(255);--> statement-breakpoint
ALTER TABLE "gap_analyses" ADD COLUMN IF NOT EXISTS "market_key" varchar(320);--> statement-breakpoint
ALTER TABLE "gap_analyses" ADD COLUMN IF NOT EXISTS "location_name" varchar(255);--> statement-breakpoint

-- ─── The market a client's headline figures describe ──────────────────────────
-- The market of the latest check that was made as the client's primary one. After
-- a client's market changes, its earlier series stays the headline until the new
-- market has been measured. Read by the views below and by the app, not granted
-- to a reporting role.
CREATE OR REPLACE VIEW "reporting"."client_primary_market" AS
SELECT DISTINCT ON (sr.client_id)
  sr.client_id,
  COALESCE(sr.market_key, 'united states|english|desktop') AS market_key,
  COALESCE(sr.location_name, 'United States') AS location_name
FROM "public"."serp_rankings" sr
WHERE sr.primary_market IS NOT FALSE
ORDER BY sr.client_id, sr.checked_at DESC;
--> statement-breakpoint

CREATE OR REPLACE VIEW "reporting"."latest_serp_rankings" AS
WITH ranked AS (
  SELECT
    sr.*,
    COALESCE(sr.market_key, 'united states|english|desktop') AS row_market_key,
    row_number() OVER (
      PARTITION BY sr.client_id, sr.keyword, COALESCE(sr.device, 'desktop'),
                   COALESCE(sr.market_key, 'united states|english|desktop')
      ORDER BY sr.checked_at DESC
    ) AS rn
  FROM "public"."serp_rankings" sr
)
SELECT
  r.client_id,
  c.name AS client_name,
  c.domain,
  r.keyword,
  COALESCE(r.device, 'desktop') AS device,
  r.position,
  r.previous_position,
  (r.position - r.previous_position) AS position_delta,
  CASE
    WHEN r.position IS NULL OR r.previous_position IS NULL THEN 'unknown'
    WHEN r.position < r.previous_position THEN 'improved'
    WHEN r.position > r.previous_position THEN 'declined'
    ELSE 'flat'
  END AS movement,
  r.url,
  r.serp_features,
  r.checked_at,
  r.row_market_key AS market_key,
  COALESCE(r.location_name, 'United States') AS location_name,
  (r.row_market_key IS NOT DISTINCT FROM pm.market_key) AS primary_market
FROM ranked r
JOIN "reporting"."clients_safe" c USING (client_id)
LEFT JOIN "reporting"."client_primary_market" pm ON pm.client_id = r.client_id
WHERE r.rn = 1;
--> statement-breakpoint

CREATE OR REPLACE VIEW "reporting"."keyword_drops_7d" AS
SELECT
  client_id,
  client_name,
  domain,
  keyword,
  device,
  previous_position,
  position AS current_position,
  position_delta,
  url,
  checked_at,
  market_key,
  location_name,
  primary_market
FROM "reporting"."latest_serp_rankings"
WHERE position IS NOT NULL
  AND previous_position IS NOT NULL
  AND position_delta >= 5
  AND checked_at >= now() - interval '7 days';
--> statement-breakpoint

CREATE OR REPLACE VIEW "reporting"."weekly_keyword_movements" AS
WITH weekly AS (
  SELECT
    sr.client_id,
    sr.keyword,
    COALESCE(sr.device, 'desktop') AS device,
    date_trunc('week', sr.checked_at)::date AS week_start,
    sr.position,
    COALESCE(sr.market_key, 'united states|english|desktop') AS market_key,
    COALESCE(sr.location_name, 'United States') AS location_name,
    row_number() OVER (
      PARTITION BY sr.client_id, sr.keyword, COALESCE(sr.device, 'desktop'),
                   COALESCE(sr.market_key, 'united states|english|desktop'),
                   date_trunc('week', sr.checked_at)
      ORDER BY sr.checked_at ASC
    ) AS rn_first,
    row_number() OVER (
      PARTITION BY sr.client_id, sr.keyword, COALESCE(sr.device, 'desktop'),
                   COALESCE(sr.market_key, 'united states|english|desktop'),
                   date_trunc('week', sr.checked_at)
      ORDER BY sr.checked_at DESC
    ) AS rn_last
  FROM "public"."serp_rankings" sr
  WHERE sr.position IS NOT NULL
)
SELECT
  w.client_id,
  c.name AS client_name,
  c.domain,
  w.keyword,
  md5(w.keyword) AS keyword_hash,
  w.device,
  w.week_start,
  count(*) AS samples,
  min(w.position) AS best_position,
  max(w.position) AS worst_position,
  round(avg(w.position)::numeric, 2) AS avg_position,
  max(w.position) FILTER (WHERE w.rn_first = 1) AS week_open_position,
  max(w.position) FILTER (WHERE w.rn_last = 1) AS week_close_position,
  (
    max(w.position) FILTER (WHERE w.rn_last = 1)
    - max(w.position) FILTER (WHERE w.rn_first = 1)
  ) AS week_delta,
  w.market_key,
  max(w.location_name) AS location_name
FROM weekly w
JOIN "reporting"."clients_safe" c USING (client_id)
GROUP BY w.client_id, c.name, c.domain, w.keyword, w.device, w.week_start, w.market_key;
--> statement-breakpoint

-- l9:non-additive: a materialized view cannot gain a column in place; it holds only derived rows and is refilled by the CREATE below
DROP MATERIALIZED VIEW IF EXISTS "reporting"."mv_weekly_keyword_movements";
--> statement-breakpoint
CREATE MATERIALIZED VIEW IF NOT EXISTS "reporting"."mv_weekly_keyword_movements" AS
SELECT * FROM "reporting"."weekly_keyword_movements";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_mv_weekly_keyword_movements_unique"
ON "reporting"."mv_weekly_keyword_movements" (client_id, keyword_hash, device, market_key, week_start);
--> statement-breakpoint

-- The rebuilt materialized view starts without the grants the old one had. They
-- are the ones scripts/reporting/provision-roles.sql gives; a database without
-- the roles gets them from that script as before.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'seo_human_reporting') THEN
    GRANT SELECT ON "reporting"."mv_weekly_keyword_movements" TO seo_human_reporting;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'seo_agent_reporting') THEN
    GRANT SELECT ON "reporting"."mv_weekly_keyword_movements" TO seo_agent_reporting;
  END IF;
END
$$;
--> statement-breakpoint

-- ─── Benchmarks: one market per client and month ──────────────────────────────
-- The monthly average position covers the market that was the client's primary one
-- at its last check of that month. Averaging a state with the whole country would
-- benchmark neither.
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
