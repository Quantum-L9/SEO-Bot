/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The four PostHog queries behind `behavior:pull-engagement`, each of one complete
 * UTC day. A rolling "last 24 hours" is another window at every run, so a retried or
 * repeated run would add evidence that is not there.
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
 * What a session did counts toward the page it did it on. A visitor who clicked a CTA
 * and then left did what the page is for, so those exits are counted apart. An action
 * here is what the browser saw: a CTA click or a form submit attempt, never a lead.
 *
 * Landings are counted on the day the session started, so a session over midnight is
 * one landing. An action it takes after midnight is not seen.
 *
 * Pages are keyed by path without query or trailing slash, the form
 * `normalizePageKey` gives an experiment's page, so a stored rate can be found
 * again. Filtering and grouping use bound values only.
 */

import { POSTHOG_EVENTS } from "../../contracts/posthog_events.js";
import { hostFilter } from "./analytics-scope.js";

export interface HogQlQuery {
  readonly sql: string;
  readonly values: Readonly<Record<string, string | number>>;
}

/** One complete UTC day, end exclusive. */
export interface UtcDay {
  /** YYYY-MM-DD */
  readonly day: string;
  readonly from: Date;
  readonly to: Date;
}

const DAY_MS = 86_400_000;

/** The `count` complete UTC days before `now`, oldest first. */
export function completeDays(now: Date, count: number): UtcDay[] {
  const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  return Array.from({ length: count }, (_, index) => {
    const from = new Date(today - (count - index) * DAY_MS);
    return {
      day: from.toISOString().slice(0, 10),
      from,
      to: new Date(from.getTime() + DAY_MS),
    };
  });
}

/**
 * Fewer sessions than this say nothing about a page's exits. The counts are read and
 * stored all the same: several quiet days together can say something.
 */
export const MIN_EXIT_SESSIONS = 5;
export const MIN_BOUNCE_SESSIONS = 3;

/**
 * Rows read per query. One more is asked for: when it comes, the day has more pages
 * than were read, and the coverage record says so.
 */
export const MAX_ROWS = 1_000;

const inDay = `timestamp >= fromUnixTimestamp({from_unix})
      AND timestamp < fromUnixTimestamp({to_unix})`;
const dayValues = ({ from, to }: UtcDay) => ({
  from_unix: Math.floor(from.getTime() / 1000),
  to_unix: Math.floor(to.getTime() / 1000),
});
const ACTION_VALUES = {
  cta_event: POSTHOG_EVENTS.CTA_CLICKED,
  lead_event: POSTHOG_EVENTS.LEAD_FORM_SUBMITTED,
} as const;

const PAGE_KEY_VALUES = { trailing_slash: "^(.+)/$", without_slash: "\\1" } as const;
const pageKey = (path: string) => `replaceRegexpOne(${path}, {trailing_slash}, {without_slash})`;

/**
 * What happened on each page.
 * Rows: [page, views, visitors, scroll %, CTA clicks, form attempts].
 */
export function pageMetricsQuery(hosts: readonly string[], day: UtcDay): HogQlQuery {
  const host = hostFilter(hosts);
  return {
    // Scroll depth is its own event in the shared contract, not a property of the pageview.
    sql: `
    SELECT
      ${pageKey("properties.$pathname")} AS page_path,
      countIf(event = {pageview_event}) AS pageviews,
      uniqIf(distinct_id, event = {pageview_event}) AS unique_visitors,
      avgIf(toFloat64OrNull(properties.scroll_depth), event = {scroll_event}) AS avg_scroll_depth,
      countIf(event = {cta_event}) AS cta_clicks,
      countIf(event = {lead_event}) AS form_attempts
    FROM events
    WHERE event IN ({pageview_event}, {scroll_event}, {cta_event}, {lead_event})
      AND ${host.sql}
      AND notEmpty(properties.$pathname)
      AND ${inDay}
    GROUP BY page_path
    HAVING pageviews > 0
    ORDER BY pageviews DESC
    LIMIT ${MAX_ROWS + 1}
  `,
    values: {
      ...PAGE_KEY_VALUES,
      ...host.values,
      ...dayValues(day),
      ...ACTION_VALUES,
      pageview_event: POSTHOG_EVENTS.PAGEVIEW,
      scroll_event: POSTHOG_EVENTS.SCROLL_DEPTH,
    },
  };
}

/**
 * Exit rate and session length per page: of the sessions that viewed the page, the
 * share that ended on it. Rows: [page, sessions, exits, exit rate, seconds, exits after an
 * action on the page].
 */
export function pageSessionsQuery(hosts: readonly string[], day: UtcDay): HogQlQuery {
  const host = hostFilter(hosts);
  return {
    sql: `
    SELECT
      page_path,
      count() AS sessions,
      countIf(exit_path = page_path) AS exits,
      exits / sessions AS exit_rate,
      avg(duration) AS avg_session_duration,
      countIf(exit_path = page_path AND actions > 0) AS exits_after_action
    FROM (
      SELECT
        ${pageKey("properties.$pathname")} AS page_path,
        $session_id AS session_key,
        ${pageKey("any(session.$exit_pathname)")} AS exit_path,
        lower(domain(any(session.$exit_current_url))) AS exit_host,
        any(session.$session_duration) AS duration,
        countIf(event = {pageview_event}) AS views,
        countIf(event IN ({cta_event}, {lead_event})) AS actions
      FROM events
      WHERE event IN ({pageview_event}, {cta_event}, {lead_event})
        AND ${host.sql}
        AND notEmpty(properties.$pathname)
        AND notEmpty($session_id)
        AND ${inDay}
      GROUP BY page_path, session_key
      HAVING views > 0
    )
    WHERE notEmpty(exit_path) AND exit_host IN (${host.placeholders})
    GROUP BY page_path
    ORDER BY sessions DESC
    LIMIT ${MAX_ROWS + 1}
  `,
    values: {
      ...PAGE_KEY_VALUES,
      ...host.values,
      ...dayValues(day),
      ...ACTION_VALUES,
      pageview_event: POSTHOG_EVENTS.PAGEVIEW,
    },
  };
}

/** Bounce rate per landing page. Rows: [landing page, sessions, bounce rate]. */
export function landingPagesQuery(hosts: readonly string[], day: UtcDay): HogQlQuery {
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
        any(session.$is_bounce) AS is_bounce,
        any(session.$start_timestamp) AS started
      FROM events
      WHERE event = {pageview_event}
        AND ${host.sql}
        AND notEmpty($session_id)
        AND ${inDay}
      GROUP BY session_key
    )
    WHERE notEmpty(landing_path)
      AND started >= fromUnixTimestamp({from_unix})
      AND landing_host IN (${host.placeholders})
      AND isNotNull(is_bounce)
    GROUP BY landing_path
    HAVING sessions >= ${MIN_BOUNCE_SESSIONS}
    ORDER BY sessions DESC
    LIMIT ${MAX_ROWS + 1}
  `,
    values: {
      ...PAGE_KEY_VALUES,
      ...host.values,
      ...dayValues(day),
      pageview_event: POSTHOG_EVENTS.PAGEVIEW,
    },
  };
}

/**
 * Where the sessions that landed on each page came from, on what device, and how many
 * of them did something. The channel is PostHog's own `$channel_type`
 * (posthog.com/docs/data/channel-type, read 2026-12-25).
 * Rows: [landing page, channel, device, sessions, sessions with an action].
 */
export function landingSegmentsQuery(hosts: readonly string[], day: UtcDay): HogQlQuery {
  const host = hostFilter(hosts);
  return {
    sql: `
    SELECT
      landing_path,
      channel,
      device,
      count() AS sessions,
      countIf(actions > 0) AS acted
    FROM (
      SELECT
        $session_id AS session_key,
        ${pageKey("any(session.$entry_pathname)")} AS landing_path,
        lower(domain(any(session.$entry_current_url))) AS landing_host,
        any(session.$start_timestamp) AS started,
        any(session.$channel_type) AS channel,
        any(properties.$device_type) AS device,
        countIf(event IN ({cta_event}, {lead_event})) AS actions
      FROM events
      WHERE event IN ({pageview_event}, {cta_event}, {lead_event})
        AND ${host.sql}
        AND notEmpty($session_id)
        AND ${inDay}
      GROUP BY session_key
    )
    WHERE notEmpty(landing_path)
      AND started >= fromUnixTimestamp({from_unix})
      AND landing_host IN (${host.placeholders})
    GROUP BY landing_path, channel, device
    ORDER BY sessions DESC
    LIMIT ${MAX_ROWS + 1}
  `,
    values: {
      ...PAGE_KEY_VALUES,
      ...host.values,
      ...dayValues(day),
      ...ACTION_VALUES,
      pageview_event: POSTHOG_EVENTS.PAGEVIEW,
    },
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
