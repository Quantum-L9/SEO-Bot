/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The client's own pages in `search_console_daily`, as SQL that a finding and the
 * measurement of its fix both read. One copy, so a page cannot be found by one rule
 * and judged by another.
 *
 *   - One property: the one with the newest stored day. A client that moved from a
 *     URL-prefix to a domain property has rows of both, and they count the same clicks.
 *   - The client's own host, with or without `www.`. A domain property also lists every
 *     subdomain, and `blog.example.com/a` is not the page `/a`.
 *   - Pages by the key everything else uses (`normalizePageKey`): no query, fragment or
 *     trailing slash.
 *
 * Google gives clicks per page and clicks per query apart, never which query brought a
 * click to which page. Nothing here joins the two, and no row is a visitor.
 */

import { type SQL, sql } from "drizzle-orm";

/** `clients.domain` as a bare host, as `bareHost` reads it. */
const BARE_DOMAIN = sql`lower(regexp_replace(
  regexp_replace(regexp_replace(c.domain, '^[a-z][a-z0-9+.-]*://', '', 'i'), '[/:?#].*$', ''),
  '^www\\.', '', 'i'))`;

/**
 * CTEs `site` (property, host, last stored day), `days` (every stored day with the
 * site's totals) and `page_days` (path, day, clicks, impressions, position weight).
 *
 * `since` is the first day to read, and may name `site.last_day`. It bounds the reading
 * itself: a site has thousands of page rows a day, kept for good. Each part is read once
 * (MATERIALIZED); inlined, the days were counted again for every page.
 */
export const searchPagesCtes = (clientId: string, since: SQL): SQL => sql`
  site AS MATERIALIZED (
    SELECT s.property, s.date AS last_day, ${BARE_DOMAIN} AS host
    FROM search_console_daily s JOIN clients c ON c.id = s.client_id
    WHERE s.client_id = ${clientId}::uuid AND s.dimension = 'total'
    ORDER BY s.date DESC, s.fetched_at DESC
    LIMIT 1
  ),
  days AS MATERIALIZED (
    SELECT s.date, s.clicks, s.impressions
    FROM search_console_daily s JOIN site USING (property)
    WHERE s.client_id = ${clientId}::uuid AND s.dimension = 'total' AND s.date >= ${since}
  ),
  page_days AS MATERIALIZED (
    SELECT regexp_replace(reporting.path_from_url(s.key), '^(.+)/$', '\\1') AS path,
           s.date,
           sum(s.clicks) AS clicks,
           sum(s.impressions) AS impressions,
           sum(s.position * s.impressions) AS position_weight
    FROM search_console_daily s JOIN site USING (property)
    WHERE s.client_id = ${clientId}::uuid AND s.dimension = 'page' AND s.date >= ${since}
      AND lower(regexp_replace(s.key, '^https?://([^/:?#]+).*$', '\\1', 'i'))
          IN (site.host, 'www.' || site.host)
    GROUP BY 1, 2
  )`;
