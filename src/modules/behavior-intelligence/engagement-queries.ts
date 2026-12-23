/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The three PostHog queries behind `behavior:pull-engagement`.
 *
 * What an event can and cannot say decides their shape. A pageview event has no
 * exit, bounce or session-length property: PostHog keeps those on the session, as
 * `$exit_pathname`, `$entry_pathname`, `$is_bounce` and `$session_duration`
 * (posthog.com/docs/data/sessions, source contents/docs/data/sessions.mdx, read
 * 2026-12-23). Read off the event they are null, and `countIf` turned that null
 * into an exit rate of 0 for every page.
 *
 * So exit, bounce and duration are read through `session.*`, the join from an event
 * to its session by session id, and each session counts once however many times it
 * loaded the page. A session PostHog has no such value for is left out of the rate;
 * when none has one, the query returns no row and the metric is stored as null.
 *
 * A session can cross hosts that share a cookie, and a path alone does not say
 * whose page it is. So the page a session ended or started on must be on one of the
 * client's hosts too; a session that ended or started elsewhere is left out.
 *
 * Pages are keyed by path without query or trailing slash, the form
 * `normalizePageKey` gives an experiment's page, so a stored rate can be found
 * again. Filtering and grouping use bound values only.
 */

import { POSTHOG_EVENTS } from "../../contracts/posthog_events.js";
import { hostFilter } from "./analytics-scope.js";

export interface HogQlQuery {
  readonly sql: string;
  readonly values: Readonly<Record<string, string>>;
}

/** Fewer sessions than this say nothing about a page's exits. */
export const MIN_EXIT_SESSIONS = 5;
export const MIN_BOUNCE_SESSIONS = 3;

const PAGE_KEY_VALUES = { trailing_slash: "^(.+)/$", without_slash: "\\1" } as const;
const pageKey = (path: string) => `replaceRegexpOne(${path}, {trailing_slash}, {without_slash})`;

/** Pageviews, visitors and scroll depth per page. Rows: [page, views, visitors, scroll %]. */
export function pageMetricsQuery(hosts: readonly string[]): HogQlQuery {
  const host = hostFilter(hosts);
  return {
    // Scroll depth is its own event in the shared contract, not a property of the pageview.
    sql: `
    SELECT
      ${pageKey("properties.$pathname")} AS page_path,
      countIf(event = {pageview_event}) AS pageviews,
      uniqIf(distinct_id, event = {pageview_event}) AS unique_visitors,
      avgIf(toFloat64OrNull(properties.scroll_depth), event = {scroll_event}) AS avg_scroll_depth
    FROM events
    WHERE event IN ({pageview_event}, {scroll_event})
      AND ${host.sql}
      AND notEmpty(properties.$pathname)
      AND timestamp > now() - interval 1 day
    GROUP BY page_path
    HAVING pageviews > 0
    ORDER BY pageviews DESC
    LIMIT 50
  `,
    values: {
      ...PAGE_KEY_VALUES,
      ...host.values,
      pageview_event: POSTHOG_EVENTS.PAGEVIEW,
      scroll_event: POSTHOG_EVENTS.SCROLL_DEPTH,
    },
  };
}

/**
 * Exit rate and session length per page: of the sessions that viewed the page, the
 * share that ended on it. Rows: [page, sessions, exits, exit rate, seconds].
 */
export function pageSessionsQuery(hosts: readonly string[]): HogQlQuery {
  const host = hostFilter(hosts);
  return {
    sql: `
    SELECT
      page_path,
      count() AS sessions,
      countIf(exit_path = page_path) AS exits,
      exits / sessions AS exit_rate,
      avg(duration) AS avg_session_duration
    FROM (
      SELECT
        ${pageKey("properties.$pathname")} AS page_path,
        $session_id AS session_key,
        ${pageKey("any(session.$exit_pathname)")} AS exit_path,
        lower(domain(any(session.$exit_current_url))) AS exit_host,
        any(session.$session_duration) AS duration
      FROM events
      WHERE event = {pageview_event}
        AND ${host.sql}
        AND notEmpty(properties.$pathname)
        AND notEmpty($session_id)
        AND timestamp > now() - interval 1 day
      GROUP BY page_path, session_key
    )
    WHERE notEmpty(exit_path) AND exit_host IN (${host.placeholders})
    GROUP BY page_path
    HAVING sessions >= ${MIN_EXIT_SESSIONS}
    ORDER BY sessions DESC
    LIMIT 500
  `,
    values: { ...PAGE_KEY_VALUES, ...host.values, pageview_event: POSTHOG_EVENTS.PAGEVIEW },
  };
}

/** Bounce rate per landing page. Rows: [landing page, sessions, bounce rate]. */
export function landingPagesQuery(hosts: readonly string[]): HogQlQuery {
  const host = hostFilter(hosts);
  return {
    sql: `
    SELECT
      landing_path,
      count() AS sessions,
      avg(is_bounce) AS bounce_rate
    FROM (
      SELECT
        $session_id AS session_key,
        ${pageKey("any(session.$entry_pathname)")} AS landing_path,
        lower(domain(any(session.$entry_current_url))) AS landing_host,
        any(session.$is_bounce) AS is_bounce
      FROM events
      WHERE event = {pageview_event}
        AND ${host.sql}
        AND notEmpty($session_id)
        AND timestamp > now() - interval 1 day
      GROUP BY session_key
    )
    WHERE notEmpty(landing_path)
      AND landing_host IN (${host.placeholders})
      AND isNotNull(is_bounce)
    GROUP BY landing_path
    HAVING sessions >= ${MIN_BOUNCE_SESSIONS}
    ORDER BY sessions DESC
    LIMIT 500
  `,
    values: { ...PAGE_KEY_VALUES, ...host.values, pageview_event: POSTHOG_EVENTS.PAGEVIEW },
  };
}

/** A finite number at or above 0, or null. A missing value is not a zero. */
export function measured(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** A rate between 0 and 1, or null. */
export function measuredRate(value: unknown): number | null {
  const rate = measured(value);
  return rate !== null && rate <= 1 ? rate : null;
}
