/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Google Search Findings (ADR-0016, ADR-0028)
 *
 * Three questions asked of the Search Console days already stored:
 *
 *   search_ctr_gap        people see the page about where they see the client's other
 *                         pages, and click it far less
 *   search_near_page_one  Google shows the page often, just past its first page
 *   search_click_decline  the page lost clicks that the rest of the site did not lose
 *
 * Each compares the client with itself. A click rate "for position 3" from somebody
 * else's study is of other queries, other result pages and another trade.
 *
 * Every rule has a floor below which it says nothing, and none runs on data older than
 * a week: a pull that stopped working must not go on raising last month's findings.
 *
 * A position is Google's average over many searches. It is not a rank anyone saw.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { sql } from "drizzle-orm";
import { searchPagesCtes } from "./search-pages.js";
import type { SignalExtractor } from "./signal-extractor.js";
import {
  normalizePageKey,
  type SignalCandidate,
  type SignalSeverity,
  type SignalType,
  signalFingerprint,
} from "./types.js";

/** Days in one comparison window: whole weeks, so weekends weigh the same in each. */
export const SEARCH_WINDOW_DAYS = 28;
/** Days that must be stored for a window that is not compared with another one. */
const MIN_STORED_DAYS = 21;
/** The newest stored day may be this old. Google finalizes two or three days late. */
const MAX_AGE_DAYS = 7;

/** Impressions a page needs before its click rate says anything. */
const MIN_IMPRESSIONS = 200;
/** Other pages in the same position band needed for a comparison. */
const MIN_PEERS = 3;
/** Clicks the page would have had at its peers' rate, at least. Fewer is chance. */
const MIN_EXPECTED_CLICKS = 10;

const MIN_NEAR_IMPRESSIONS = 500;
const MIN_CLICKS_BEFORE = 50;

type Row = Record<string, unknown>;

function num(value: unknown): number | null {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
}
const day = (value: unknown) => (typeof value === "string" ? value.slice(0, 10) : null);

function signal(
  clientId: string,
  signalType: SignalType,
  row: Row,
  finding: {
    severity: SignalSeverity;
    confidence: number;
    evidence: Record<string, unknown>;
    group: string;
  },
): SignalCandidate | null {
  const page = typeof row.path === "string" ? normalizePageKey(row.path) : null;
  if (!page) return null;
  return {
    clientId,
    signalType,
    entityType: "page",
    entityId: page,
    severity: finding.severity,
    confidence: finding.confidence,
    evidence: {
      page_path: page,
      source: "google_search_console",
      window_start: day(row.window_start),
      window_end: day(row.window_end),
      ...finding.evidence,
    },
    fingerprint: signalFingerprint(clientId, signalType, page),
    groupKey: `${finding.group}:${page}`,
  };
}

/** The last window: its bounds, the pages in it, and how many of its days are stored. */
const lastWindow = (clientId: string) => sql`
  ${searchPagesCtes(clientId, sql`site.last_day - ${SEARCH_WINDOW_DAYS - 1}::int`)},
  span AS (
    SELECT last_day AS window_end, last_day - ${SEARCH_WINDOW_DAYS - 1}::int AS window_start
    FROM site
    WHERE last_day >= current_date - ${MAX_AGE_DAYS}::int
  ),
  pages AS (
    SELECT p.path, sum(p.clicks)::float8 AS clicks, sum(p.impressions)::float8 AS impressions,
           (sum(p.position_weight) / nullif(sum(p.impressions), 0))::float8 AS position
    FROM page_days p JOIN span ON p.date BETWEEN span.window_start AND span.window_end
    GROUP BY p.path
  )`;

export const searchCtrGapExtractor: SignalExtractor = {
  signalType: "search_ctr_gap",
  description: "Pages clicked far less than the client's other pages at about the same position.",
  // The home page is left out on both sides: it is found mostly by the business's own
  // name, and nobody clicks another page as they click that.
  query: (clientId) => sql`
    WITH ${lastWindow(clientId)},
    banded AS (
      SELECT *, clicks / impressions AS ctr,
             CASE WHEN position < 2 THEN 1 WHEN position < 4 THEN 2
                  WHEN position < 7 THEN 3 WHEN position < 11 THEN 4 END AS band
      FROM pages
      WHERE impressions >= ${MIN_IMPRESSIONS} AND path <> '/'
    )
    SELECT b.path, b.clicks, b.impressions, b.position, b.ctr, peers.ctr AS peer_ctr,
           peers.pages AS peer_pages, span.window_start::text, span.window_end::text
    FROM banded b
    CROSS JOIN span
    CROSS JOIN LATERAL (
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY o.ctr) AS ctr, count(*) AS pages
      FROM banded o WHERE o.band = b.band AND o.path <> b.path
    ) peers
    WHERE b.band IS NOT NULL
      AND (SELECT count(*) FROM days WHERE date BETWEEN span.window_start AND span.window_end) >= ${MIN_STORED_DAYS}
      AND peers.pages >= ${MIN_PEERS}
      AND b.ctr < peers.ctr / 2
      AND b.impressions * peers.ctr >= ${MIN_EXPECTED_CLICKS}
    ORDER BY b.impressions * peers.ctr - b.clicks DESC
    LIMIT 25
  `,
  mapRow: (row, clientId) => {
    const [clicks, impressions, position, ctr, peerCtr, peers] = [
      num(row.clicks),
      num(row.impressions),
      num(row.position),
      num(row.ctr),
      num(row.peer_ctr),
      num(row.peer_pages),
    ];
    if (clicks === null || !impressions || position === null || ctr === null) return null;
    if (peerCtr === null || peers === null || peers < MIN_PEERS || ctr >= peerCtr / 2) return null;
    const missed = impressions * peerCtr - clicks;
    return signal(clientId, "search_ctr_gap", row, {
      severity: missed >= 100 ? "high" : "medium",
      confidence: impressions >= 1_000 ? 0.85 : 0.7,
      evidence: {
        clicks,
        impressions,
        average_position: position,
        click_rate: ctr,
        peer_click_rate: peerCtr,
        peer_pages: peers,
      },
      group: "snippet",
    });
  },
};

export const searchNearPageOneExtractor: SignalExtractor = {
  signalType: "search_near_page_one",
  description: "Pages Google shows often, just past its first page of results.",
  query: (clientId) => sql`
    WITH ${lastWindow(clientId)}
    SELECT p.*, span.window_start::text, span.window_end::text
    FROM pages p CROSS JOIN span
    WHERE p.position >= 10.5 AND p.position <= 20
      AND p.impressions >= ${MIN_NEAR_IMPRESSIONS}
      AND (SELECT count(*) FROM days WHERE date BETWEEN span.window_start AND span.window_end) >= ${MIN_STORED_DAYS}
    ORDER BY p.impressions DESC
    LIMIT 25
  `,
  mapRow: (row, clientId) => {
    const [clicks, impressions, position] = [
      num(row.clicks),
      num(row.impressions),
      num(row.position),
    ];
    if (clicks === null || position === null || (impressions ?? 0) < MIN_NEAR_IMPRESSIONS)
      return null;
    return signal(clientId, "search_near_page_one", row, {
      severity: (impressions ?? 0) >= 2_000 ? "high" : "medium",
      confidence: 0.7,
      evidence: { clicks, impressions, average_position: position },
      group: "search",
    });
  },
};

export const searchClickDeclineExtractor: SignalExtractor = {
  signalType: "search_click_decline",
  description: "Pages that lost search clicks the rest of the site did not lose.",
  // Both windows whole, or nothing: four missing days look like a fall. The rest of the
  // site is the control. When it fell too, the cause is a season, a holiday or Google,
  // and not this page.
  query: (clientId) => sql`
    WITH ${searchPagesCtes(clientId, sql`site.last_day - ${2 * SEARCH_WINDOW_DAYS - 1}::int`)},
    span AS (
      SELECT last_day AS window_end,
             last_day - ${SEARCH_WINDOW_DAYS - 1}::int AS window_start,
             last_day - ${2 * SEARCH_WINDOW_DAYS - 1}::int AS previous_start
      FROM site
      WHERE last_day >= current_date - ${MAX_AGE_DAYS}::int
    ),
    totals AS (
      SELECT count(*) AS stored,
             sum(d.clicks) FILTER (WHERE d.date >= span.window_start) AS clicks,
             sum(d.clicks) FILTER (WHERE d.date < span.window_start) AS clicks_before
      FROM days d JOIN span ON d.date BETWEEN span.previous_start AND span.window_end
    ),
    pages AS (
      SELECT p.path,
             coalesce(sum(p.clicks) FILTER (WHERE p.date >= span.window_start), 0)::float8 AS clicks,
             coalesce(sum(p.clicks) FILTER (WHERE p.date < span.window_start), 0)::float8 AS clicks_before
      FROM page_days p JOIN span ON p.date BETWEEN span.previous_start AND span.window_end
      GROUP BY p.path
    )
    SELECT p.*,
           greatest(t.clicks - p.clicks, 0)::float8 AS rest_clicks,
           greatest(t.clicks_before - p.clicks_before, 0)::float8 AS rest_clicks_before,
           span.window_start::text, span.window_end::text, span.previous_start::text
    FROM pages p CROSS JOIN totals t CROSS JOIN span
    WHERE t.stored = ${2 * SEARCH_WINDOW_DAYS}
      AND p.clicks_before >= ${MIN_CLICKS_BEFORE}
      AND p.clicks <= p.clicks_before * 0.7
    ORDER BY p.clicks_before - p.clicks DESC
    LIMIT 25
  `,
  mapRow: (row, clientId) => {
    const [clicks, before, rest, restBefore] = [
      num(row.clicks),
      num(row.clicks_before),
      num(row.rest_clicks),
      num(row.rest_clicks_before),
    ];
    if (clicks === null || before === null || before < MIN_CLICKS_BEFORE) return null;
    const change = clicks / before - 1;
    // With too few clicks elsewhere there is nothing to compare with, and the finding
    // says so instead of passing for one that was checked.
    const restChange =
      rest !== null && restBefore !== null && restBefore >= MIN_CLICKS_BEFORE
        ? rest / restBefore - 1
        : null;
    if (change > -0.3 || (restChange !== null && change > restChange - 0.2)) return null;
    return signal(clientId, "search_click_decline", row, {
      severity: change <= -0.5 && before >= 200 ? "high" : "medium",
      confidence: restChange === null ? 0.6 : 0.8,
      evidence: {
        clicks,
        previous_clicks: before,
        change,
        rest_of_site_change: restChange,
        previous_window_start: day(row.previous_start),
      },
      group: "search",
    });
  },
};

// ─── In words ────────────────────────────────────────────────────────────────

const percent = (value: unknown, digits = 0) => `${(Number(value) * 100).toFixed(digits)}%`;
const whole = (value: unknown) => String(Math.round(Number(value)));

/**
 * One finding as an operator reads it. The proposal carries only this text to
 * Website-Bot, so the numbers, their days and their limits are in it.
 */
export function describeSearchSignal({ signalType, evidence: e }: SignalCandidate): string {
  const days = `Google Search Console, ${String(e.window_start)} to ${String(e.window_end)}`;
  switch (signalType) {
    case "search_ctr_gap":
      return (
        `${percent(e.click_rate, 1)} of people who saw it in Google clicked it (${whole(e.clicks)} of ` +
        `${whole(e.impressions)}), against ${percent(e.peer_click_rate, 1)} on ${whole(e.peer_pages)} ` +
        `other pages of this site at about the same average position ` +
        `(${Number(e.average_position).toFixed(1)}). ${days}.`
      );
    case "search_near_page_one":
      return (
        `Google showed it ${whole(e.impressions)} times at an average position of ` +
        `${Number(e.average_position).toFixed(1)}, just past the first page, for ` +
        `${whole(e.clicks)} clicks. ${days}.`
      );
    case "search_click_decline":
      return (
        `Clicks from Google went from ${whole(e.previous_clicks)} to ${whole(e.clicks)} ` +
        `(${percent(e.change)}) from one 28-day window to the next. ` +
        (e.rest_of_site_change === null
          ? "The rest of the site has too few clicks to compare with. "
          : `The rest of the site changed by ${percent(e.rest_of_site_change)}. `) +
        `${days}.`
      );
    default:
      return "";
  }
}
