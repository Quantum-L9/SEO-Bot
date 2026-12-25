/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Did a release change what people do with a page in Google, or after arriving from it?
 * (ADR-0016 Measure step, ADR-0028)
 *
 * A before and an after are not proof that the release did it. So this looks for the
 * ordinary other explanations and, when one fits, says which and gives no verdict:
 *
 *   - the page was shown in another place: a click rate falls with position whatever
 *     the title says;
 *   - the rest of the site moved the same way: a season, a holiday, or Google;
 *   - the two numbers are as close as chance would make them.
 *
 * What is left is still an association. No verdict here says a release caused anything.
 */

import { sql } from "drizzle-orm";
import { getDb } from "../core/database/index.js";
import { ORGANIC_CHANNEL } from "./behavior-signal.js";
import { searchPagesCtes } from "./search-pages.js";

const GROWTH_TARGETS = [
  "page_search_ctr",
  "page_search_clicks",
  "landing_action_rate",
  "verified_backlinks",
] as const;
export type GrowthTargetMetric = (typeof GROWTH_TARGETS)[number];

export function isGrowthTarget(metric: string): metric is GrowthTargetMetric {
  return (GROWTH_TARGETS as readonly string[]).includes(metric);
}

export interface GrowthComparison {
  readonly baseline: number | null;
  readonly measured: number | null;
  readonly delta: number | null;
  readonly sampleCountBaseline: number;
  readonly sampleCountMeasured: number;
  /** Another explanation the numbers do not rule out. No verdict is given with one. */
  readonly confounder?: string;
}

interface Windows {
  readonly baselineStart: Date;
  readonly baselineEnd: Date;
  readonly measurementStart: Date;
  readonly measurementEnd: Date;
}

/** Impressions each side needs before a click rate is one. */
const MIN_IMPRESSIONS = 200;
/** Clicks the page had before, at least, for a change in them to be read. */
const MIN_CLICKS = 30;
/** Average positions apart from which a click rate is of another place in the results. */
const MAX_POSITION_SHIFT = 1;
/** How much further than the rest of the site a page must move, in share of its clicks. */
const MIN_BEYOND_SITE = 0.2;
/** Google's days are awaited this long after a window closes, then judged as stored. */
const MAX_WAIT_DAYS = 10;

const DAY_MS = 86_400_000;
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/**
 * The whole days inside each window. The day of the release is half of each. Google's
 * days are Pacific Time, so the day before it, by UTC, can hold the release as well.
 */
function dayWindows(windows: Windows) {
  return {
    before: {
      from: isoDay(new Date(windows.baselineStart.getTime() + DAY_MS)),
      to: isoDay(new Date(windows.baselineEnd.getTime() - 2 * DAY_MS)),
    },
    after: {
      from: isoDay(new Date(windows.measurementStart.getTime() + DAY_MS)),
      to: isoDay(new Date(windows.measurementEnd.getTime() - DAY_MS)),
    },
  };
}

/** Whether two rates differ by no more than chance would make them (90%, two sided). */
export function withinChance(
  [hitsA, ofA]: readonly [number, number],
  [hitsB, ofB]: readonly [number, number],
): boolean {
  if (ofA <= 0 || ofB <= 0) return true;
  const pooled = (hitsA + hitsB) / (ofA + ofB);
  const error = Math.sqrt(pooled * (1 - pooled) * (1 / ofA + 1 / ofB));
  return Math.abs(hitsA / ofA - hitsB / ofB) <= 1.645 * error;
}

/** The same for two counts over different numbers of days, each a Poisson count. */
export function countWithinChance(
  [countA, daysA]: readonly [number, number],
  [countB, daysB]: readonly [number, number],
): boolean {
  if (daysA <= 0 || daysB <= 0) return true;
  const error = Math.sqrt(countA / daysA ** 2 + countB / daysB ** 2);
  return Math.abs(countA / daysA - countB / daysB) <= 1.645 * error;
}

type Row = Record<string, unknown>;
const num = (value: unknown): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

async function one(query: ReturnType<typeof sql>): Promise<Row> {
  const result = await getDb().execute(query);
  return ((result as unknown as { rows: Row[] }).rows ?? [])[0] ?? {};
}

/**
 * Whether the numbers a metric needs are in. A window that closed yesterday is judged on
 * days Google has not finalized yet, and those days would read as a fall in clicks.
 */
export async function growthDataSettled(
  metric: GrowthTargetMetric,
  clientId: string,
  windows: Windows,
  now: Date,
): Promise<boolean> {
  if (now.getTime() > windows.measurementEnd.getTime() + MAX_WAIT_DAYS * DAY_MS) return true;
  const { after } = dayWindows(windows);
  if (metric === "landing_action_rate") return isoDay(now) > after.to;
  // Pages of other sites are read once a week: a link of the last day shows a week later.
  if (metric === "verified_backlinks")
    return now.getTime() >= windows.measurementEnd.getTime() + 7 * DAY_MS;
  const row = await one(sql`
    WITH ${searchPagesCtes(clientId, sql`site.last_day`)} SELECT last_day::text AS last_day FROM site
  `);
  return typeof row.last_day === "string" && row.last_day >= after.to;
}

function comparison(
  baseline: number | null,
  measured: number | null,
  samples: readonly [number, number],
  confounder?: string,
): GrowthComparison {
  return {
    baseline,
    measured,
    delta: baseline !== null && measured !== null ? measured - baseline : null,
    sampleCountBaseline: samples[0],
    sampleCountMeasured: samples[1],
    ...(confounder ? { confounder } : {}),
  };
}

/**
 * New links seen on other sites' pages before and after, per four weeks because the two
 * windows have different lengths. A site that linked before anyone looked is no new link.
 */
async function compareLinks(clientId: string, windows: Windows): Promise<GrowthComparison> {
  const WEEK = "7 days";
  const { baselineStart, baselineEnd, measurementStart, measurementEnd } = windows;
  const row = await one(sql`
    SELECT
      (SELECT count(*) FROM link_prospects
        WHERE client_id = ${clientId}::uuid AND status <> 'existing_link'
          AND link_first_seen >= ${baselineStart} AND link_first_seen < ${baselineEnd}) AS before,
      (SELECT count(*) FROM link_prospects
        WHERE client_id = ${clientId}::uuid AND status <> 'existing_link'
          AND link_first_seen >= ${measurementStart}
          AND link_first_seen <= ${measurementEnd}::timestamp + ${WEEK}::interval) AS after,
      (SELECT count(*) FROM job_executions
        WHERE client_id = ${clientId}::uuid AND job_name = 'links:discover-prospects'
          AND status = 'completed'
          AND started_at >= ${baselineStart} AND started_at < ${baselineEnd}) AS checks_before,
      (SELECT count(*) FROM job_executions
        WHERE client_id = ${clientId}::uuid AND job_name = 'links:discover-prospects'
          AND status = 'completed'
          AND started_at >= ${measurementStart}
          AND started_at <= ${measurementEnd}::timestamp + ${WEEK}::interval) AS checks_after
  `);
  const perFourWeeks = (links: unknown, from: Date, to: Date) =>
    (num(links) * 28 * DAY_MS) / (to.getTime() - from.getTime());
  return comparison(
    perFourWeeks(row.before, baselineStart, baselineEnd),
    perFourWeeks(row.after, measurementStart, new Date(measurementEnd.getTime() + 7 * DAY_MS)),
    [num(row.checks_before), num(row.checks_after)],
  );
}

export async function compareGrowth(
  metric: GrowthTargetMetric,
  clientId: string,
  page: string,
  windows: Windows,
): Promise<GrowthComparison> {
  if (metric === "verified_backlinks") return compareLinks(clientId, windows);
  const { before, after } = dayWindows(windows);
  if (metric === "landing_action_rate") {
    // Counted from when a page was read by the day: older rows have no landings.
    const row = await one(sql`
      WITH landings AS (
        SELECT pe.measured_on AS day, (segment ->> 'sessions')::int AS sessions,
               (segment ->> 'acted')::int AS acted
        FROM page_engagement pe
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(pe.landings) = 'array' THEN pe.landings ELSE '[]'::jsonb END
        ) AS segment
        WHERE pe.client_id = ${clientId}::uuid AND pe.page_path = ${page}
          AND segment ->> 'channel' = ${ORGANIC_CHANNEL}
      )
      SELECT sum(sessions) FILTER (WHERE day BETWEEN ${before.from}::date AND ${before.to}::date) AS sessions_before,
             sum(acted) FILTER (WHERE day BETWEEN ${before.from}::date AND ${before.to}::date) AS acted_before,
             sum(sessions) FILTER (WHERE day BETWEEN ${after.from}::date AND ${after.to}::date) AS sessions_after,
             sum(acted) FILTER (WHERE day BETWEEN ${after.from}::date AND ${after.to}::date) AS acted_after
      FROM landings
    `);
    const was = [num(row.acted_before), num(row.sessions_before)] as const;
    const is = [num(row.acted_after), num(row.sessions_after)] as const;
    return comparison(
      was[1] > 0 ? was[0] / was[1] : null,
      is[1] > 0 ? is[0] / is[1] : null,
      [was[1], is[1]],
      withinChance(was, is) ? "the difference is within what chance alone would give" : undefined,
    );
  }

  const row = await one(sql`
    WITH ${searchPagesCtes(clientId, sql`${before.from}::date`)},
    span AS (
      SELECT date, clicks, date <= ${before.to}::date AS before
      FROM days
      WHERE date BETWEEN ${before.from}::date AND ${before.to}::date
         OR date BETWEEN ${after.from}::date AND ${after.to}::date
    ),
    joined AS (
      SELECT span.before, span.clicks AS site_clicks, coalesce(p.clicks, 0) AS clicks,
             coalesce(p.impressions, 0) AS impressions,
             coalesce(p.position_weight, 0) AS position_weight
      FROM span LEFT JOIN page_days p ON p.date = span.date AND p.path = ${page}
    )
    SELECT count(*) FILTER (WHERE before) AS days_before,
           count(*) FILTER (WHERE NOT before) AS days_after,
           sum(clicks) FILTER (WHERE before) AS clicks_before,
           sum(clicks) FILTER (WHERE NOT before) AS clicks_after,
           sum(impressions) FILTER (WHERE before) AS impressions_before,
           sum(impressions) FILTER (WHERE NOT before) AS impressions_after,
           sum(position_weight) FILTER (WHERE before) AS position_before,
           sum(position_weight) FILTER (WHERE NOT before) AS position_after,
           sum(greatest(site_clicks - clicks, 0)) FILTER (WHERE before) AS rest_before,
           sum(greatest(site_clicks - clicks, 0)) FILTER (WHERE NOT before) AS rest_after
    FROM joined
  `);
  const samples = [num(row.days_before), num(row.days_after)] as const;
  const clicks = [num(row.clicks_before), num(row.clicks_after)] as const;
  const shown = [num(row.impressions_before), num(row.impressions_after)] as const;

  if (metric === "page_search_ctr") {
    if (shown[0] < MIN_IMPRESSIONS || shown[1] < MIN_IMPRESSIONS)
      return comparison(null, null, samples);
    const position = [num(row.position_before) / shown[0], num(row.position_after) / shown[1]];
    const moved = position[1] - position[0];
    return comparison(
      clicks[0] / shown[0],
      clicks[1] / shown[1],
      samples,
      Math.abs(moved) > MAX_POSITION_SHIFT
        ? `its average position moved from ${position[0].toFixed(1)} to ${position[1].toFixed(1)}, which changes a click rate by itself`
        : withinChance([clicks[0], shown[0]], [clicks[1], shown[1]])
          ? "the difference is within what chance alone would give"
          : undefined,
    );
  }

  if (samples[0] === 0 || samples[1] === 0 || clicks[0] < MIN_CLICKS)
    return comparison(null, null, samples);
  // Per stored day, because the two windows have different lengths.
  const perDay = [clicks[0] / samples[0], clicks[1] / samples[1]] as const;
  const change = perDay[1] / perDay[0] - 1;
  const rest = [num(row.rest_before), num(row.rest_after)] as const;
  const restChange =
    rest[0] >= MIN_CLICKS ? rest[1] / samples[1] / (rest[0] / samples[0]) - 1 : null;
  const withTheSite =
    restChange !== null &&
    Math.sign(restChange) === Math.sign(change) &&
    Math.abs(change) < Math.abs(restChange) + MIN_BEYOND_SITE;
  return comparison(
    perDay[0],
    perDay[1],
    samples,
    withTheSite
      ? `the rest of the site moved the same way (${(restChange * 100).toFixed(0)}%)`
      : countWithinChance([clicks[0], samples[0]], [clicks[1], samples[1]])
        ? "the difference is within what chance alone would give"
        : undefined,
  );
}
