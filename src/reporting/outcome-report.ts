/* L9_META
 * layer: reporting
 * role: client_outcome_report
 * status: active
 * version: 1.0.0
 */

/**
 * Client outcome report — the client-visible proof of value.
 *
 * Pure: `buildOutcomeReport` takes rows already loaded for one client and one
 * period and returns a JSON report; `renderOutcomeReportMarkdown` renders it.
 * Loading lives in `outcome-report-data.ts`, so both halves test without a DB.
 *
 * Honesty contract (every section):
 *   - `source` names where the numbers come from;
 *   - `status` is `ok` only when stored observations exist for the period,
 *     otherwise `no_data` with a `note` saying why;
 *   - nothing is estimated, interpolated or defaulted. A missing value is
 *     `null`, never 0.
 */

import type { LeadAttemptsReading } from "../modules/behavior-intelligence/lead-attempts.js";
import {
  measurementEnabled,
  REFERRING_DOMAINS_CAPABILITY,
  SEARCH_PERFORMANCE_CAPABILITY,
} from "../modules/search-measurement/client-config.js";
import {
  placeLabel,
  primaryMarketKeyOf,
  storedLocationName,
  storedMarketKey,
} from "../services/search-markets.js";
import {
  buildGrowthSections,
  changeLines,
  engagementLines,
  funnelLines,
  type GrowthInput,
  type GrowthSections,
  linkLines,
} from "./growth-report.js";

export const OUTCOME_REPORT_SCHEMA = "l9.seo-bot.outcome-report.v1" as const;

// ─── Input rows (shape of the stored observations) ───────────────────────────

export interface ReportClient {
  id: string;
  name: string;
  domain: string;
  config: unknown;
}

export interface RankingObservation {
  keyword: string;
  position: number | null;
  url: string | null;
  device: string | null;
  /** The search market it was read in; absent on a row older than migration 0009. */
  marketKey?: string | null;
  locationName?: string | null;
  primaryMarket?: boolean | null;
  checkedAt: Date;
}

export interface VitalsObservation {
  url: string;
  source: string;
  /** `page` or `origin`; null on a row from before the scope was recorded. */
  scope: string | null;
  device: string | null;
  /** `measured`, `no_data` or `failed`. */
  status: string;
  /** 75 for field data, null for a lab run. */
  percentile: number | null;
  tbt: number | null;
  lcp: number | null;
  inp: number | null;
  cls: number | null;
  rating: string | null;
  measuredAt: Date;
}

export interface CitationObservation {
  query: string;
  platform: string;
  cited: boolean;
  citedUrl: string | null;
  competitorCited: string | null;
  checkedAt: Date;
}

export interface LlmUsageObservation {
  module: string;
  cost: number;
}

/** One stored Search Console day: the property's own total. */
export interface SearchConsoleTotal {
  /** Pacific Time day, YYYY-MM-DD. */
  date: string;
  clicks: number;
  impressions: number;
  position: number;
}

/** A page or query summed over the period's stored days. */
export interface SearchConsoleKeyTotal {
  key: string;
  clicks: number;
  impressions: number;
  /** Impression-weighted. Null without an impression. */
  position: number | null;
}

/** A section whose observations could not be read. */
export interface SectionUnavailable {
  unavailable: string;
  /** True when a later run may succeed, so a stored report should be repaired. */
  retry: boolean;
}

export interface SearchConsoleObservations {
  property: string;
  /** Every stored day of the comparison windows (see searchWindows). */
  totals: SearchConsoleTotal[];
  /** The last pull failed, and none succeeded since: its error. */
  lastFailure?: { at: string; error: string } | null;
  /** Stored days as long as a pull reads: rows past that are missing. */
  cutDays?: number;
  /** Summed over the current window. */
  topPages: SearchConsoleKeyTotal[];
  topQueries: SearchConsoleKeyTotal[];
}

export interface ReferringDomainObservation {
  /** UTC day, YYYY-MM-DD. */
  snapshotDate: string;
  referringDomains: number;
  backlinks: number | null;
}

export interface ReferringDomainObservations {
  target: string | null;
  /** Up to the end of the period, earlier snapshots included. */
  snapshots: ReferringDomainObservation[];
}

export interface OutcomeReportInput {
  client: ReportClient;
  period: { from: Date; to: Date };
  generatedAt: Date;
  /** Observations inside [from, to). */
  rankings: RankingObservation[];
  /** Observations before `from` — newest first is not required. */
  rankingsBefore: RankingObservation[];
  vitals: VitalsObservation[];
  vitalsBefore: VitalsObservation[];
  citations: CitationObservation[];
  llmUsage: LlmUsageObservation[];
  leadAttempts: LeadAttemptsReading;
  searchConsole: SearchConsoleObservations | SectionUnavailable;
  referringDomains: ReferringDomainObservations | SectionUnavailable;
  growth: Pick<GrowthInput, "engagement" | "links" | "changes">;
}

// ─── Output ──────────────────────────────────────────────────────────────────

export type SectionStatus = "ok" | "no_data";

export interface ReportSection<T> {
  source: string;
  status: SectionStatus;
  note?: string;
  data: T | null;
}

export interface KeywordOutcome {
  keyword: string;
  /** Present when the keyword is in the client's tracked target list. */
  priority: string | null;
  tracked: boolean;
  status: "no_data" | "ranking" | "not_in_results";
  /** Latest observed position in the period; null = not found in the checked results. */
  position: number | null;
  /** Position at the start of the period (last observation before it, else first in it). */
  startPosition: number | null;
  /** startPosition − position. Positive = moved up. Null when either end is unranked/unknown. */
  delta: number | null;
  url: string | null;
  lastCheckedAt: string | null;
  observations: number;
}

export interface VitalsOutcome {
  url: string;
  source: string;
  /** Whether the values are of this page or of the whole site at this address. */
  scope: string;
  device: string | null;
  /** 75 for field data (real visits), null for a single lab run. */
  percentile: number | null;
  /** Total Blocking Time, lab only. It is not an INP. */
  tbtMs: number | null;
  lcpMs: number | null;
  inpMs: number | null;
  cls: number | null;
  rating: string | null;
  measuredAt: string;
  previous: {
    lcpMs: number | null;
    inpMs: number | null;
    cls: number | null;
    measuredAt: string;
  } | null;
}

export interface CitationOutcome {
  checks: number;
  cited: number;
  citationRatePct: number;
  byPlatform: Array<{ platform: string; checks: number; cited: number }>;
  queries: Array<{
    query: string;
    platform: string;
    cited: boolean;
    citedUrl: string | null;
    competitorCited: string | null;
    checkedAt: string;
  }>;
}

export interface SpendOutcome {
  llmUsd: number;
  llmCalls: number;
  byModule: Array<{ module: string; usd: number; calls: number }>;
}

export interface SearchTraffic {
  /** First and last Pacific Time day of the window, inclusive. */
  from: string;
  to: string;
  /** Days of the window that are stored. */
  days: number;
  clicks: number;
  impressions: number;
  /** clicks ÷ impressions. Null without an impression. */
  ctrPct: number | null;
  /** Impression-weighted. Null without an impression. */
  averagePosition: number | null;
}

export interface SearchKeyTraffic extends Omit<SearchTraffic, "from" | "to" | "days"> {
  key: string;
}

export interface SearchConsoleOutcome {
  property: string;
  /** Length of both windows, in days. */
  windowDays: number;
  current: SearchTraffic;
  /** The window before; null unless every day of both windows is stored. */
  previous: SearchTraffic | null;
  topPages: SearchKeyTraffic[];
  topQueries: SearchKeyTraffic[];
}

export interface ReferringDomainsOutcome {
  target: string;
  referringDomains: number;
  backlinks: number | null;
  snapshotDate: string;
  /** Last snapshot before the period, else the first in it; null when there is only one. */
  start: ReferringDomainObservation | null;
  /** referringDomains − start.referringDomains. */
  change: number | null;
  history: ReferringDomainObservation[];
}

export interface LeadAttemptsOutcome {
  formSubmitAttempts: number;
  pageviews: number;
  host: string;
}

export interface OutcomeReport extends GrowthSections {
  schema: typeof OUTCOME_REPORT_SCHEMA;
  client: { id: string; canonicalClientId: string | null; name: string; domain: string };
  period: { from: string; to: string };
  generatedAt: string;
  rankings: ReportSection<{
    summary: {
      keywords: number;
      withData: number;
      improved: number;
      declined: number;
      unchanged: number;
      enteredResults: number;
      leftResults: number;
    };
    keywords: KeywordOutcome[];
    /** Where the figures above were read. Null when nothing was checked. */
    location: string | null;
    /** The client's other declared markets that were checked, each on its own. */
    otherMarkets: Array<{ location: string; keywords: KeywordOutcome[] }>;
  }>;
  coreWebVitals: ReportSection<{ measurements: VitalsOutcome[] }>;
  aiCitations: ReportSection<CitationOutcome>;
  searchConsole: ReportSection<SearchConsoleOutcome>;
  referringDomains: ReportSection<ReferringDomainsOutcome>;
  leads: ReportSection<LeadAttemptsOutcome>;
  spend: ReportSection<SpendOutcome>;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function trackedKeywords(config: unknown): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const list = record(config).targetKeywords;
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const kw = record(item).keyword;
    if (typeof kw !== "string" || !kw.trim()) continue;
    const priority = record(item).priority;
    out.set(kw, typeof priority === "string" ? priority : null);
  }
  return out;
}

function byTime<T>(get: (row: T) => Date) {
  return (a: T, b: T) => get(a).getTime() - get(b).getTime();
}

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

// ─── Sections ────────────────────────────────────────────────────────────────

/** The outcome of each keyword from the observations of ONE search market. */
function keywordOutcomes(
  tracked: Map<string, string | null>,
  rankings: readonly RankingObservation[],
  rankingsBefore: readonly RankingObservation[],
  listTracked: boolean,
): KeywordOutcome[] {
  const inPeriod = new Map<string, RankingObservation[]>();
  for (const row of rankings) {
    const list = inPeriod.get(row.keyword) ?? [];
    list.push(row);
    inPeriod.set(row.keyword, list);
  }
  const lastBefore = new Map<string, RankingObservation>();
  for (const row of [...rankingsBefore].sort(byTime((r) => r.checkedAt))) {
    lastBefore.set(row.keyword, row);
  }

  const keywordNames = [
    ...new Set([...(listTracked ? tracked.keys() : []), ...inPeriod.keys()]),
  ].sort();
  return keywordNames.map((keyword) => {
    const rows = (inPeriod.get(keyword) ?? []).sort(byTime((r) => r.checkedAt));
    const base: Omit<KeywordOutcome, "status" | "position" | "startPosition" | "delta"> = {
      keyword,
      priority: tracked.get(keyword) ?? null,
      tracked: tracked.has(keyword),
      url: null,
      lastCheckedAt: null,
      observations: rows.length,
    };
    if (rows.length === 0) {
      return { ...base, status: "no_data", position: null, startPosition: null, delta: null };
    }
    const latest = rows[rows.length - 1];
    const start = lastBefore.get(keyword) ?? rows[0];
    const delta =
      latest.position !== null && start.position !== null ? start.position - latest.position : null;
    return {
      ...base,
      status: latest.position === null ? "not_in_results" : "ranking",
      position: latest.position,
      startPosition: start.position,
      delta,
      url: latest.url,
      lastCheckedAt: latest.checkedAt.toISOString(),
    };
  });
}

/**
 * The headline figures cover the client's primary market. Its other markets are
 * listed beside them, each compared with itself: a position in one place says
 * nothing about a position in another.
 */
function rankingsSection(input: OutcomeReportInput): OutcomeReport["rankings"] {
  const source = "serp_rankings (DataForSEO SERP checks, job serp:check-rankings)";
  const tracked = trackedKeywords(input.client.config);
  const primaryKey = primaryMarketKeyOf(input.rankings) ?? primaryMarketKeyOf(input.rankingsBefore);
  const ofMarket = (key: string | null) => (row: RankingObservation) =>
    storedMarketKey(row) === key;
  const primaryRows = input.rankings.filter(ofMarket(primaryKey));
  const keywords = keywordOutcomes(
    tracked,
    primaryRows,
    input.rankingsBefore.filter(ofMarket(primaryKey)),
    true,
  );
  const location = primaryRows[0] ? storedLocationName(primaryRows[0]) : null;
  const otherLocations = new Map(
    input.rankings
      .filter((row) => storedMarketKey(row) !== primaryKey)
      .map((row) => [storedMarketKey(row), storedLocationName(row)]),
  );
  const otherMarkets = [...otherLocations]
    .map(([key, name]) => ({
      location: name,
      keywords: keywordOutcomes(
        tracked,
        input.rankings.filter(ofMarket(key)),
        input.rankingsBefore.filter(ofMarket(key)),
        false,
      ),
    }))
    .sort((a, b) => a.location.localeCompare(b.location));

  const withData = keywords.filter((k) => k.status !== "no_data");
  if (withData.length === 0) {
    return {
      source,
      status: "no_data",
      note:
        tracked.size === 0
          ? "No data yet: no target keywords are configured and no ranking checks were stored for this period."
          : "No data yet: no ranking check was stored for this period. Tracked keywords are listed with status no_data.",
      data: keywords.length
        ? {
            summary: {
              keywords: keywords.length,
              withData: 0,
              improved: 0,
              declined: 0,
              unchanged: 0,
              enteredResults: 0,
              leftResults: 0,
            },
            keywords,
            location,
            otherMarkets,
          }
        : null,
    };
  }
  return {
    source,
    status: "ok",
    data: {
      summary: {
        keywords: keywords.length,
        withData: withData.length,
        improved: withData.filter((k) => k.delta !== null && k.delta > 0).length,
        declined: withData.filter((k) => k.delta !== null && k.delta < 0).length,
        unchanged: withData.filter((k) => k.delta === 0).length,
        enteredResults: withData.filter((k) => k.startPosition === null && k.position !== null)
          .length,
        leftResults: withData.filter((k) => k.startPosition !== null && k.position === null).length,
      },
      keywords,
      location,
      otherMarkets,
    },
  };
}

function vitalsKey(row: VitalsObservation): string {
  return `${row.url}|${row.source}|${row.scope}|${row.device ?? ""}`;
}

function vitalsSection(input: OutcomeReportInput): OutcomeReport["coreWebVitals"] {
  const source = "web_vitals (PageSpeed Insights, CrUX, PostHog RUM; job vitals:check-all-sources)";
  // A row whose scope is unknown cannot be compared with anything, so it is not reported.
  const usable = (row: VitalsObservation) => row.status === "measured" && row.scope !== null;
  const vitals = input.vitals.filter(usable);
  if (vitals.length === 0) {
    const failed = input.vitals.some((row) => row.status === "failed");
    return {
      source,
      status: "no_data",
      note: failed
        ? "Not measured: every measurement attempted in this period failed or had no data."
        : "No data yet: no Core Web Vitals measurement was stored for this period.",
      data: null,
    };
  }
  const latest = new Map<string, VitalsObservation>();
  for (const row of [...vitals].sort(byTime((r) => r.measuredAt))) latest.set(vitalsKey(row), row);
  const previous = new Map<string, VitalsObservation>();
  for (const row of [...input.vitalsBefore].filter(usable).sort(byTime((r) => r.measuredAt)))
    previous.set(vitalsKey(row), row);

  const measurements: VitalsOutcome[] = [...latest.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, row]) => {
      const prev = previous.get(key);
      return {
        url: row.url,
        source: row.source,
        scope: row.scope as string,
        device: row.device,
        percentile: row.percentile,
        tbtMs: row.tbt,
        lcpMs: row.lcp,
        inpMs: row.inp,
        cls: row.cls,
        rating: row.rating,
        measuredAt: row.measuredAt.toISOString(),
        previous: prev
          ? {
              lcpMs: prev.lcp,
              inpMs: prev.inp,
              cls: prev.cls,
              measuredAt: prev.measuredAt.toISOString(),
            }
          : null,
      };
    });
  return { source, status: "ok", data: { measurements } };
}

function citationsSection(input: OutcomeReportInput): OutcomeReport["aiCitations"] {
  const source = "aeo_citations (AI answer-engine checks, job aeo:check-citations)";
  if (input.citations.length === 0) {
    return {
      source,
      status: "no_data",
      note: "No data yet: no AEO/GEO citation check was stored for this period.",
      data: null,
    };
  }
  const platforms = new Map<string, { checks: number; cited: number }>();
  for (const row of input.citations) {
    const p = platforms.get(row.platform) ?? { checks: 0, cited: 0 };
    p.checks += 1;
    if (row.cited) p.cited += 1;
    platforms.set(row.platform, p);
  }
  const cited = input.citations.filter((c) => c.cited).length;
  return {
    source,
    status: "ok",
    data: {
      checks: input.citations.length,
      cited,
      citationRatePct: round((cited / input.citations.length) * 100, 1),
      byPlatform: [...platforms.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([platform, p]) => ({ platform, ...p })),
      queries: [...input.citations].sort(byTime((r) => r.checkedAt)).map((c) => ({
        query: c.query,
        platform: c.platform,
        cited: c.cited,
        citedUrl: c.citedUrl,
        competitorCited: c.competitorCited,
        checkedAt: c.checkedAt.toISOString(),
      })),
    },
  };
}

const LEAD_NO_DATA: Record<Extract<LeadAttemptsReading, { status: "no_data" }>["reason"], string> =
  {
    project_not_mapped: "no PostHog project is mapped to this client.",
    query_key_missing: "no PostHog query key is configured, so the events cannot be read.",
    host_unknown: "the client has no usable domain to filter its own events by.",
    query_failed: "the PostHog query failed when this report was built.",
    no_events:
      "PostHog holds no pageview and no form event for this client's host in this period, so tracking is not confirmed.",
  };

function leadsSection(input: OutcomeReportInput): OutcomeReport["leads"] {
  const source = "PostHog event lead_form_submitted, sent by the site when a form is submitted";
  const reading = input.leadAttempts;
  if (reading.status === "no_data") {
    return {
      source,
      status: "no_data",
      note: `No data yet: ${LEAD_NO_DATA[reading.reason]}`,
      data: null,
    };
  }
  return {
    source,
    status: "ok",
    note:
      "Counts submit attempts seen in the browser on the client's own hosts. It does not confirm that a " +
      "form was accepted, delivered or a genuine enquiry, and visitors who block analytics are not counted. " +
      "A site whose pages do not send the form event also reads as 0.",
    data: {
      formSubmitAttempts: reading.attempts,
      pageviews: reading.pageviews,
      host: reading.host,
    },
  };
}

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** The calendar days [from, to) touches, both ends inclusive. */
export function reportDays(period: { from: Date; to: Date }): {
  first: string;
  last: string;
  count: number;
} {
  const first = isoDay(period.from);
  const last = isoDay(new Date(period.to.getTime() - 1));
  return { first, last, count: (Date.parse(last) - Date.parse(first)) / 86_400_000 + 1 };
}

function rates(clicks: number, impressions: number, position: number | null) {
  return {
    clicks,
    impressions,
    ctrPct: impressions > 0 ? round((clicks / impressions) * 100, 2) : null,
    averagePosition: position === null ? null : round(position, 1),
  };
}

const shiftDay = (day: string, by: number) => isoDay(new Date(Date.parse(day) + by * 86_400_000));

export interface DayWindow {
  from: string;
  to: string;
}

/** Length of the Search Console windows: the period in whole days. */
export function searchWindowDays(period: { from: Date; to: Date }): number {
  return Math.max(1, Math.round((period.to.getTime() - period.from.getTime()) / 86_400_000));
}

/**
 * Two equally long windows ending at the last finalized day. Google finalizes
 * 2-3 days late, so the calendar period itself would set a part of a week
 * against a whole one and show a drop that did not happen.
 */
export function searchWindows(
  lastDay: string,
  days: number,
): { current: DayWindow; previous: DayWindow } {
  const from = shiftDay(lastDay, 1 - days);
  return {
    current: { from, to: lastDay },
    previous: { from: shiftDay(from, -days), to: shiftDay(from, -1) },
  };
}

/** The last stored day inside the period, or null. */
export function lastSearchDay(
  totals: readonly { date: string }[],
  period: { from: Date; to: Date },
): string | null {
  const days = reportDays(period);
  return totals
    .map((t) => t.date)
    .filter((date) => date >= days.first && date <= days.last)
    .reduce<string | null>((last, date) => (last === null || date > last ? date : last), null);
}

function searchTraffic(window: DayWindow, totals: SearchConsoleTotal[]): SearchTraffic {
  const rows = totals.filter((t) => t.date >= window.from && t.date <= window.to);
  const clicks = rows.reduce((sum, r) => sum + r.clicks, 0);
  const impressions = rows.reduce((sum, r) => sum + r.impressions, 0);
  const weighted = rows.reduce((sum, r) => sum + r.position * r.impressions, 0);
  return {
    ...window,
    days: rows.length,
    ...rates(clicks, impressions, impressions > 0 ? weighted / impressions : null),
  };
}

const keyTraffic = (row: SearchConsoleKeyTotal): SearchKeyTraffic => ({
  key: row.key,
  ...rates(row.clicks, row.impressions, row.position),
});

function unavailableSection(source: string, reading: SectionUnavailable) {
  return {
    source,
    status: "no_data" as const,
    note: `No data yet: ${reading.unavailable}`,
    data: null,
  };
}

function searchConsoleSection(input: OutcomeReportInput): OutcomeReport["searchConsole"] {
  const source =
    "search_console_daily (Google Search Console, web search, finalized data; job serp:pull-search-console)";
  const reading = input.searchConsole;
  const enabled = measurementEnabled(input.client.config, SEARCH_PERFORMANCE_CAPABILITY);
  const off = {
    unavailable: "Search Console collection is not switched on for this client.",
    retry: false,
  };
  if ("unavailable" in reading) {
    return unavailableSection(source, enabled || reading.retry ? reading : off);
  }
  const { property, totals, topPages, topQueries, lastFailure, cutDays } = reading;
  // Google being late and a pull being refused look the same in the stored days.
  const failure = lastFailure
    ? `The last pull failed on ${lastFailure.at.slice(0, 10)}: ${lastFailure.error}`
    : null;
  const lastDay = lastSearchDay(totals, input.period);
  if (lastDay === null) {
    return unavailableSection(
      source,
      enabled
        ? {
            unavailable:
              `no finalized Search Console day is stored for ${property} in this period. ` +
              (failure ?? "Google finalizes data 2-3 days late."),
            retry: false,
          }
        : off,
    );
  }
  const windowDays = searchWindowDays(input.period);
  const windows = searchWindows(lastDay, windowDays);
  const current = searchTraffic(windows.current, totals);
  const previous = searchTraffic(windows.previous, totals);
  const comparable = current.days === windowDays && previous.days === windowDays;
  const comparison = comparable
    ? `compared with ${previous.from} to ${previous.to}`
    : `not compared with ${previous.from} to ${previous.to}, because ${current.days} and ${previous.days} of ${windowDays} days are stored`;
  return {
    source,
    status: "ok",
    note:
      `Covers the latest ${windowDays} finalized days, ${current.from} to ${current.to}, ${comparison}. ` +
      "Google finalizes data 2-3 days late and omits days without data. Days are Pacific Time. " +
      "Page and query rows need not add up to the totals." +
      (cutDays
        ? ` ${cutDays} stored days are longer than a pull reads; their quietest rows are missing.`
        : "") +
      (failure ? ` ${failure}` : ""),
    data: {
      property,
      windowDays,
      current,
      previous: comparable ? previous : null,
      topPages: topPages.map(keyTraffic),
      topQueries: topQueries.map(keyTraffic),
    },
  };
}

function referringDomainsSection(input: OutcomeReportInput): OutcomeReport["referringDomains"] {
  const source =
    "referring_domain_snapshots (DataForSEO backlinks summary; job links:snapshot-referring-domains)";
  if ("unavailable" in input.referringDomains) {
    return unavailableSection(source, input.referringDomains);
  }
  const { target } = input.referringDomains;
  const days = reportDays(input.period);
  const history = [...input.referringDomains.snapshots]
    .filter((s) => s.snapshotDate <= days.last)
    .sort((a, b) => a.snapshotDate.localeCompare(b.snapshotDate));
  const current = history.filter((s) => s.snapshotDate >= days.first);
  const latest = current[current.length - 1];
  if (!target || !latest) {
    const enabled = measurementEnabled(input.client.config, REFERRING_DOMAINS_CAPABILITY);
    const last = history[history.length - 1];
    return {
      source,
      status: "no_data",
      note: enabled
        ? `No data yet: no referring-domain snapshot was stored in this period${last ? ` (last one ${last.snapshotDate})` : ""}.`
        : "No data yet: referring-domain snapshots are not switched on for this client.",
      data: null,
    };
  }
  const before = history.filter((s) => s.snapshotDate < days.first);
  const start = before[before.length - 1] ?? (current.length > 1 ? current[0] : null) ?? null;
  return {
    source,
    status: "ok",
    data: {
      target,
      referringDomains: latest.referringDomains,
      backlinks: latest.backlinks,
      snapshotDate: latest.snapshotDate,
      start,
      change: start ? latest.referringDomains - start.referringDomains : null,
      history,
    },
  };
}

function spendSection(input: OutcomeReportInput): OutcomeReport["spend"] {
  const source = "llm_usage (LLM cost recorded per call by SEO-Bot)";
  const scopeNote =
    "Covers LLM spend only. DataForSEO, PageSpeed and other third-party API costs are not metered per client.";
  if (input.llmUsage.length === 0) {
    return {
      source,
      status: "no_data",
      note: `No LLM usage was recorded for this client in this period. ${scopeNote}`,
      data: null,
    };
  }
  const modules = new Map<string, { usd: number; calls: number }>();
  let total = 0;
  for (const row of input.llmUsage) {
    const m = modules.get(row.module) ?? { usd: 0, calls: 0 };
    m.usd += row.cost;
    m.calls += 1;
    modules.set(row.module, m);
    total += row.cost;
  }
  return {
    source,
    status: "ok",
    note: scopeNote,
    data: {
      llmUsd: round(total, 4),
      llmCalls: input.llmUsage.length,
      byModule: [...modules.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([module, m]) => ({ module, usd: round(m.usd, 4), calls: m.calls })),
    },
  };
}

// ─── Public API ──────────────────────────────────────────────────────────────

export type RepairableSection = "leads" | "searchConsole" | "referringDomains";

/** Sections that failed to load, as opposed to having no data, and may load later. */
export function failedSections(input: OutcomeReportInput): RepairableSection[] {
  const failed: RepairableSection[] = [];
  if (input.leadAttempts.status === "no_data" && input.leadAttempts.reason === "query_failed") {
    failed.push("leads");
  }
  for (const name of ["searchConsole", "referringDomains"] as const) {
    const observations = input[name];
    if ("unavailable" in observations && observations.retry) failed.push(name);
  }
  return failed;
}

export function buildOutcomeReport(input: OutcomeReportInput): OutcomeReport {
  const canonical = record(input.client.config).canonicalClientId;
  return {
    schema: OUTCOME_REPORT_SCHEMA,
    client: {
      id: input.client.id,
      canonicalClientId: typeof canonical === "string" ? canonical : null,
      name: input.client.name,
      domain: input.client.domain,
    },
    period: { from: input.period.from.toISOString(), to: input.period.to.toISOString() },
    generatedAt: input.generatedAt.toISOString(),
    rankings: rankingsSection(input),
    coreWebVitals: vitalsSection(input),
    aiCitations: citationsSection(input),
    searchConsole: searchConsoleSection(input),
    referringDomains: referringDomainsSection(input),
    leads: leadsSection(input),
    spend: spendSection(input),
    ...buildGrowthSections({
      period: input.period,
      leadAttempts: input.leadAttempts,
      ...input.growth,
    }),
  };
}

/**
 * Free text (a query is typed by a stranger) kept inside its own table cell.
 * Backslashes go first: in a query that already holds one before a pipe, escaping
 * the pipe alone would leave an escaped backslash and a live cell border.
 */
function cellText(value: string): string {
  return value.replace(/\s+/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

function searchKeyTable(title: string, rows: SearchKeyTraffic[]): string[] {
  if (rows.length === 0) return [];
  return [
    `| ${title} | Clicks | Impressions | CTR (%) | Position |`,
    "|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${cellText(r.key)} | ${r.clicks} | ${r.impressions} | ${cell(r.ctrPct)} | ${cell(r.averagePosition)} |`,
    ),
    "",
  ];
}

function searchConsoleLines(data: SearchConsoleOutcome): string[] {
  const line = (label: string, t: SearchTraffic) =>
    `| ${label} | ${t.from} to ${t.to} | ${t.days} | ${t.clicks} | ${t.impressions} | ${cell(t.ctrPct)} | ${cell(t.averagePosition)} |`;
  return [
    "| Window | Dates | Days with data | Clicks | Impressions | CTR (%) | Position |",
    "|---|---|---|---|---|---|---|",
    line(`Latest ${data.windowDays} days`, data.current),
    ...(data.previous ? [line(`${data.windowDays} days before`, data.previous)] : []),
    "",
    ...searchKeyTable("Page", data.topPages),
    ...searchKeyTable("Query", data.topQueries),
  ];
}

function referringDomainLines(data: ReferringDomainsOutcome): string[] {
  const change =
    data.start === null || data.change === null
      ? "no earlier snapshot"
      : `${data.change >= 0 ? "+" : ""}${data.change} since ${data.start.snapshotDate}`;
  return [
    `${data.referringDomains} referring domains on ${data.snapshotDate} (${change}).`,
    "",
    "| Snapshot | Referring domains | Backlinks |",
    "|---|---|---|",
    ...data.history.map(
      (s) => `| ${s.snapshotDate} | ${s.referringDomains} | ${cell(s.backlinks)} |`,
    ),
    "",
  ];
}

function cell(value: number | string | null | undefined): string {
  return value === null || value === undefined ? "—" : String(value);
}

function sectionHeader<T>(title: string, section: ReportSection<T>): string[] {
  const lines = [`## ${title}`, "", `_Source: ${section.source}_`, ""];
  if (section.note) lines.push(`> ${section.note}`, "");
  return lines;
}

function keywordTable(keywords: readonly KeywordOutcome[]): string[] {
  const lines = ["| Keyword | Position | Start | Change | Status |", "|---|---|---|---|---|"];
  for (const k of keywords) {
    const change =
      k.delta === null ? "—" : k.delta > 0 ? `▲ ${k.delta}` : k.delta < 0 ? `▼ ${-k.delta}` : "0";
    const status =
      k.status === "no_data"
        ? "no data yet"
        : k.status === "not_in_results"
          ? "not in results"
          : "ranking";
    lines.push(
      `| ${k.keyword} | ${cell(k.position)} | ${cell(k.startPosition)} | ${change} | ${status} |`,
    );
  }
  return [...lines, ""];
}

export function renderOutcomeReportMarkdown(report: OutcomeReport): string {
  const lines: string[] = [
    `# SEO outcome report — ${report.client.domain}`,
    "",
    `**Client:** ${report.client.name}  `,
    `**Period:** ${report.period.from} → ${report.period.to}  `,
    `**Generated:** ${report.generatedAt}`,
    "",
  ];

  lines.push(...sectionHeader("Keyword rankings", report.rankings));
  const rk = report.rankings.data;
  if (rk) {
    if (report.rankings.status === "ok") {
      const s = rk.summary;
      lines.push(
        `${rk.location ? `Searched from ${placeLabel(rk.location)}: ` : ""}${s.withData}/${s.keywords} keywords checked · ${s.improved} improved · ${s.declined} declined · ` +
          `${s.unchanged} unchanged · ${s.enteredResults} entered results · ${s.leftResults} left results`,
        "",
      );
    }
    lines.push(...keywordTable(rk.keywords));
    for (const market of rk.otherMarkets)
      lines.push(
        `Searched from ${placeLabel(market.location)}:`,
        "",
        ...keywordTable(market.keywords),
      );
  }

  lines.push(...sectionHeader("Core Web Vitals", report.coreWebVitals));
  const cwv = report.coreWebVitals.data;
  if (cwv) {
    lines.push(
      "| URL | Source | Device | LCP (ms) | INP (ms) | CLS | Rating | Previous LCP / INP / CLS |",
      "|---|---|---|---|---|---|---|---|",
    );
    for (const m of cwv.measurements) {
      const prev = m.previous
        ? `${cell(m.previous.lcpMs)} / ${cell(m.previous.inpMs)} / ${cell(m.previous.cls)}`
        : "no earlier data";
      lines.push(
        `| ${m.url} | ${m.source} | ${cell(m.device)} | ${cell(m.lcpMs)} | ${cell(m.inpMs)} | ${cell(m.cls)} | ${cell(m.rating)} | ${prev} |`,
      );
    }
    lines.push("");
  }

  lines.push(...sectionHeader("AI answer-engine citations (AEO/GEO)", report.aiCitations));
  const ai = report.aiCitations.data;
  if (ai) {
    lines.push(`Cited in ${ai.cited} of ${ai.checks} checks (${ai.citationRatePct}%).`, "");
    lines.push("| Platform | Checks | Cited |", "|---|---|---|");
    for (const p of ai.byPlatform) lines.push(`| ${p.platform} | ${p.checks} | ${p.cited} |`);
    lines.push("");
  }

  lines.push(...sectionHeader("Google Search performance", report.searchConsole));
  if (report.searchConsole.data) lines.push(...searchConsoleLines(report.searchConsole.data));

  lines.push(...sectionHeader("Referring domains", report.referringDomains));
  if (report.referringDomains.data)
    lines.push(...referringDomainLines(report.referringDomains.data));

  lines.push(...sectionHeader("Lead form submit attempts", report.leads));
  if (report.leads.data)
    lines.push(`Lead form submit attempts: ${report.leads.data.formSubmitAttempts}.`, "");

  // A snapshot stored before these sections existed has none of them.
  const growth: Array<[string, ReportSection<unknown> | undefined, () => string[]]> = [
    [
      "What visitors did",
      report.engagement,
      () => engagementLines(report.engagement.data as never),
    ],
    ["From visit to lead", report.funnel, () => funnelLines(report.funnel.data as never)],
    ["Links from other sites", report.links, () => linkLines(report.links.data as never)],
    ["Changes and what they did", report.changes, () => changeLines(report.changes.data as never)],
  ];
  for (const [title, section, body] of growth) {
    if (!section) continue;
    lines.push(...sectionHeader(title, section));
    if (section.data) lines.push(...body());
  }

  lines.push(...sectionHeader("SEO-Bot spend", report.spend));
  const sp = report.spend.data;
  if (sp) {
    lines.push(`LLM spend: $${sp.llmUsd.toFixed(4)} across ${sp.llmCalls} calls.`, "");
    lines.push("| Module | USD | Calls |", "|---|---|---|");
    for (const m of sp.byModule) lines.push(`| ${m.module} | ${m.usd.toFixed(4)} | ${m.calls} |`);
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/** The closed ISO week (Mon 00:00 UTC → Mon 00:00 UTC) before `now`. */
export function previousWeekPeriod(now: Date): { from: Date; to: Date } {
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const daysSinceMonday = (to.getUTCDay() + 6) % 7;
  to.setUTCDate(to.getUTCDate() - daysSinceMonday);
  const from = new Date(to);
  from.setUTCDate(from.getUTCDate() - 7);
  return { from, to };
}
