/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Several days of `page_engagement` as one figure per page. Pure.
 *
 * A row is a page on a day. Read as if it were a page, one busy page fills a "top
 * five" by itself, and the number of rows passes for the number of pages.
 *
 * Rates are weighted by the sessions behind them, so a day with three visits does not
 * count as much as one with three hundred. Visitors are not summed: the same person on
 * two days would be counted twice.
 */

import type { schema } from "../../core/database/index.js";
import type { LandingSegment } from "./engagement-store.js";

export type EngagementRow = Pick<
  typeof schema.pageEngagement.$inferSelect,
  | "pagePath"
  | "avgTimeOnPage"
  | "avgScrollDepth"
  | "bounceRate"
  | "exitRate"
  | "totalPageviews"
  | "period"
  | "measuredOn"
  | "sessions"
  | "exits"
  | "exitsAfterAction"
  | "ctaClicks"
  | "formAttempts"
  | "landings"
  | "computedAt"
>;

export interface PageSummary {
  readonly pagePath: string;
  /** Days with a pageview. */
  readonly days: number;
  readonly pageviews: number;
  /** Sessions that viewed the page, or null when no row counted them. */
  readonly sessions: number | null;
  readonly exitRate: number | null;
  /** Exit rate without the visitors who left after a CTA click or form attempt. */
  readonly exitRateWithoutAction: number | null;
  readonly bounceRate: number | null;
  /** Mean length, in seconds, of the whole sessions that viewed the page. */
  readonly sessionSeconds: number | null;
  /** Percent, 0–100. */
  readonly scrollPercent: number | null;
  readonly ctaClicks: number | null;
  readonly formAttempts: number | null;
  readonly landings: readonly LandingSegment[];
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;
const textOrNull = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/** The segments of a stored row. Anything that is not one is left out. */
export function landingSegments(stored: unknown): LandingSegment[] {
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((item): LandingSegment[] => {
    const { channel, device, sessions, acted } = (item ?? {}) as Record<string, unknown>;
    return isCount(sessions) && isCount(acted) && acted <= sessions
      ? [{ channel: textOrNull(channel), device: textOrNull(device), sessions, acted }]
      : [];
  });
}

/** Segments with the same `key` added up, most sessions first. */
export function mergeSegments(
  segments: readonly LandingSegment[],
  key: (segment: LandingSegment) => { channel: string | null; device: string | null } = (s) => s,
): LandingSegment[] {
  const merged = new Map<string, LandingSegment>();
  for (const segment of segments) {
    const { channel, device } = key(segment);
    const id = JSON.stringify([channel, device]);
    const sum = merged.get(id);
    merged.set(id, {
      channel,
      device,
      sessions: (sum?.sessions ?? 0) + segment.sessions,
      acted: (sum?.acted ?? 0) + segment.acted,
    });
  }
  return [...merged.values()].sort((a, b) => b.sessions - a.sessions);
}

/** One row per page and day: the newest reading. Older rows had one per run. */
export function newestPerDay<
  T extends Pick<EngagementRow, "pagePath" | "measuredOn" | "period" | "computedAt">,
>(rows: readonly T[]): T[] {
  const newest = new Map<string, T>();
  for (const row of rows) {
    const id = JSON.stringify([row.pagePath, row.measuredOn ?? row.period]);
    const seen = newest.get(id);
    // A row that names its day outranks one that only names the day it was read.
    const dated = row.measuredOn !== null;
    const seenDated = seen !== undefined && seen.measuredOn !== null;
    if (!seen || (dated === seenDated ? row.computedAt > seen.computedAt : dated))
      newest.set(id, row);
  }
  return [...newest.values()];
}

function weighted(pairs: ReadonlyArray<readonly [number | null, number]>): number | null {
  let sum = 0;
  let weight = 0;
  for (const [value, by] of pairs) {
    if (value === null || by <= 0) continue;
    sum += value * by;
    weight += by;
  }
  return weight > 0 ? sum / weight : null;
}

/** The sum of the known values, or null when none is known. */
function total(values: ReadonlyArray<number | null>): number | null {
  const known = values.filter((value) => value !== null);
  return known.length > 0 ? known.reduce((sum, value) => sum + value, 0) : null;
}

/** Most viewed page first. */
export function summarizeEngagement(rows: readonly EngagementRow[]): PageSummary[] {
  const pages = new Map<string, EngagementRow[]>();
  for (const row of newestPerDay(rows)) {
    const days = pages.get(row.pagePath);
    if (days) days.push(row);
    else pages.set(row.pagePath, [row]);
  }
  const summaries = [...pages].map(([pagePath, days]): PageSummary => {
    const views = (row: EngagementRow) => row.totalPageviews ?? 0;
    const visits = (row: EngagementRow) => row.sessions ?? views(row);
    const landings = mergeSegments(days.flatMap((row) => landingSegments(row.landings)));
    const landed = (row: EngagementRow) =>
      landingSegments(row.landings).reduce((sum, segment) => sum + segment.sessions, 0) ||
      views(row);
    return {
      pagePath,
      days: days.length,
      pageviews: days.reduce((sum, row) => sum + views(row), 0),
      sessions: total(days.map((row) => row.sessions)),
      exitRate: weighted(
        days.map((row) => [
          row.exits !== null && row.sessions ? row.exits / row.sessions : row.exitRate,
          visits(row),
        ]),
      ),
      exitRateWithoutAction: weighted(
        days.map((row) => [
          row.exits === null || row.exitsAfterAction === null || !row.sessions
            ? null
            : (row.exits - row.exitsAfterAction) / row.sessions,
          visits(row),
        ]),
      ),
      bounceRate: weighted(days.map((row) => [row.bounceRate, landed(row)])),
      sessionSeconds: weighted(days.map((row) => [row.avgTimeOnPage, visits(row)])),
      scrollPercent: weighted(days.map((row) => [row.avgScrollDepth, views(row)])),
      ctaClicks: total(days.map((row) => row.ctaClicks)),
      formAttempts: total(days.map((row) => row.formAttempts)),
      landings,
    };
  });
  return summaries.sort(
    (a, b) => b.pageviews - a.pageviews || a.pagePath.localeCompare(b.pagePath),
  );
}
