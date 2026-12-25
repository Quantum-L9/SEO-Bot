/* L9_META
 * layer: reporting
 * role: client_outcome_report_data
 * status: active
 * version: 1.0.0
 */

/**
 * Data side of the client outcome report: read the period's observations
 * (read-only, client-scoped; lead form attempts come live from PostHog, the
 * rest from the database) and persist / fetch weekly snapshots.
 *
 * Snapshots are stored as `job_executions` rows (`job_name =
 * reports:outcome-snapshot`, report in `metadata`). That table is already
 * migrated, client-scoped and append-style, so no schema migration is needed.
 * A snapshot is written once per (client, period). A re-run for the same week
 * only fills in sections that had failed to load; otherwise it writes nothing.
 */

import { and, desc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { getConfig } from "../core/config.js";
import { getDb, schema } from "../core/database/index.js";
import { resolveAnalyticsScope } from "../modules/behavior-intelligence/analytics-scope.js";
import {
  type LeadAttemptsReading,
  readLeadFormAttempts,
} from "../modules/behavior-intelligence/lead-attempts.js";
import { searchConsoleProperty } from "../modules/search-measurement/client-config.js";
import { propertyOwnership } from "../modules/search-measurement/property-ownership.js";
import { MAX_ROWS_PER_DAY } from "../modules/search-measurement/search-console.js";
import { bareHost } from "../services/client-host.js";
import { loadGrowth } from "./growth-report-data.js";
import {
  buildOutcomeReport,
  type DayWindow,
  failedSections,
  lastSearchDay,
  type OutcomeReport,
  type OutcomeReportInput,
  type ReferringDomainObservations,
  type RepairableSection,
  renderOutcomeReportMarkdown,
  reportDays,
  type SearchConsoleObservations,
  type SectionUnavailable,
  searchWindowDays,
  searchWindows,
} from "./outcome-report.js";

export const OUTCOME_SNAPSHOT_JOB = "reports:outcome-snapshot";

/** Bound on pre-period rows read to find each series' starting point. */
const BEFORE_LIMIT = 1000;
/** Pages and queries listed in the Search Console section. */
const SEARCH_TOP_LIMIT = 10;
/** Weekly snapshots listed as referring-domain history: half a year. */
const REFERRING_DOMAIN_HISTORY = 26;

const MEASUREMENT_MIGRATION = "0007_search_measurement";

/** Postgres 42P01 for exactly this table, however deeply the driver error is wrapped. */
function isMissingTable(error: unknown, table: string): boolean {
  for (let e = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    if ((e as { code?: unknown }).code === "42P01") return e.message.includes(`"${table}"`);
  }
  return false;
}

/**
 * The search measurement tables are newer than the report, so on a database
 * without their migration only their own section is empty. Any other error is a
 * fault and still fails the report.
 */
async function orUnmigrated<T>(table: string, load: Promise<T>): Promise<T | SectionUnavailable> {
  try {
    return await load;
  } catch (error) {
    if (!isMissingTable(error, table)) throw error;
    return {
      unavailable: `the table ${table} does not exist. Apply migration ${MEASUREMENT_MIGRATION}.`,
      retry: true,
    };
  }
}

async function loadSearchConsole(
  clientId: string,
  property: string,
  period: { from: Date; to: Date },
): Promise<SearchConsoleObservations> {
  const db = getDb();
  const table = schema.searchConsoleDaily;
  const days = reportDays(period);
  const windowDays = searchWindowDays(period);
  const scope = (dimension: string, window: DayWindow) =>
    and(
      eq(table.clientId, clientId),
      eq(table.property, property),
      eq(table.dimension, dimension),
      gte(table.date, window.from),
      lte(table.date, window.to),
    );
  const clicks = sql<number>`sum(${table.clicks})::int`;
  const impressions = sql<number>`sum(${table.impressions})::int`;
  const top = (dimension: "page" | "query", window: DayWindow) =>
    db
      .select({
        key: table.key,
        clicks,
        impressions,
        position: sql<
          number | null
        >`sum(${table.position} * ${table.impressions}) / nullif(sum(${table.impressions}), 0)`,
      })
      .from(table)
      .where(scope(dimension, window))
      .groupBy(table.key)
      .orderBy(desc(clicks), desc(impressions), table.key)
      .limit(SEARCH_TOP_LIMIT);
  // The last finalized day is known only from the totals, and can be as early as
  // the first day of the period: read far enough back for both windows then.
  const totals = await db
    .select({
      date: table.date,
      clicks: table.clicks,
      impressions: table.impressions,
      position: table.position,
    })
    .from(table)
    .where(
      scope("total", {
        from: searchWindows(days.first, windowDays).previous.from,
        to: days.last,
      }),
    );
  const lastDay = lastSearchDay(totals, period);
  const lastFailure = await lastPullFailure(clientId);
  if (lastDay === null) return { property, totals, topPages: [], topQueries: [], lastFailure };
  const { current } = searchWindows(lastDay, windowDays);
  const [topPages, topQueries, cut] = await Promise.all([
    top("page", current),
    top("query", current),
    db
      .select({ date: table.date })
      .from(table)
      .where(
        and(
          eq(table.clientId, clientId),
          eq(table.property, property),
          inArray(table.dimension, ["page", "query"]),
          gte(table.date, current.from),
          lte(table.date, current.to),
        ),
      )
      .groupBy(table.date, table.dimension)
      .having(sql`count(*) >= ${MAX_ROWS_PER_DAY}`),
  ]);
  const cutDays = new Set(cut.map(({ date }) => date)).size;
  return { property, totals, topPages, topQueries, lastFailure, cutDays };
}

/** The newest finished Search Console pull, when it failed. */
async function lastPullFailure(clientId: string): Promise<{ at: string; error: string } | null> {
  const { jobExecutions } = schema;
  const [last] = await getDb()
    .select({
      status: jobExecutions.status,
      error: jobExecutions.error,
      startedAt: jobExecutions.startedAt,
    })
    .from(jobExecutions)
    .where(
      and(
        eq(jobExecutions.jobName, "serp:pull-search-console"),
        eq(jobExecutions.clientId, clientId),
        inArray(jobExecutions.status, ["completed", "failed"]),
      ),
    )
    .orderBy(desc(jobExecutions.startedAt))
    .limit(1);
  return last?.status === "failed" && last.startedAt
    ? {
        at: last.startedAt.toISOString(),
        error: (last.error ?? "no reason recorded").slice(0, 300),
      }
    : null;
}

/** The client's own rows, and only for a property that is the client's own. */
async function loadOwnSearchConsole(
  client: { id: string; domain: string; config: unknown },
  period: { from: Date; to: Date },
): Promise<SearchConsoleObservations | SectionUnavailable> {
  const property = searchConsoleProperty(client.domain, client.config);
  const ownership = propertyOwnership(property, client);
  if (!ownership.owned) {
    return {
      unavailable: `the Search Console property was refused: ${ownership.reason}.`,
      retry: false,
    };
  }
  return loadSearchConsole(client.id, property, period);
}

async function loadReferringDomains(
  clientId: string,
  domain: string,
  period: { from: Date; to: Date },
): Promise<ReferringDomainObservations> {
  const target = bareHost(domain);
  if (!target) return { target, snapshots: [] };
  const table = schema.referringDomainSnapshots;
  const snapshots = await getDb()
    .select({
      snapshotDate: table.snapshotDate,
      referringDomains: table.referringDomains,
      backlinks: table.backlinks,
    })
    .from(table)
    .where(
      and(
        eq(table.clientId, clientId),
        eq(table.target, target),
        lte(table.snapshotDate, reportDays(period).last),
      ),
    )
    .orderBy(desc(table.snapshotDate))
    .limit(REFERRING_DOMAIN_HISTORY);
  return { target, snapshots };
}

async function loadLeadAttempts(
  client: Parameters<typeof resolveAnalyticsScope>[0],
  period: { from: Date; to: Date },
): Promise<LeadAttemptsReading> {
  const config = getConfig();
  const scope = await resolveAnalyticsScope(client, config.POSTHOG_PERSONAL_API_KEY);
  return readLeadFormAttempts({ scope, period }, { baseUrl: config.POSTHOG_API_URL });
}

export async function loadOutcomeReportInput(
  clientId: string,
  period: { from: Date; to: Date },
  now: Date = new Date(),
): Promise<OutcomeReportInput | null> {
  const db = getDb();
  const [row] = await db
    .select({
      id: schema.clients.id,
      name: schema.clients.name,
      domain: schema.clients.domain,
      config: schema.clients.config,
      posthogProjectId: schema.clients.posthogProjectId,
      posthogApiKey: schema.clients.posthogApiKey,
    })
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);
  if (!row) return null;
  // The PostHog key stays here: the report input carries only what is reported.
  const { posthogProjectId: _project, posthogApiKey: _key, ...client } = row;

  const { from, to } = period;
  const rankingColumns = {
    keyword: schema.serpRankings.keyword,
    position: schema.serpRankings.position,
    url: schema.serpRankings.url,
    device: schema.serpRankings.device,
    marketKey: schema.serpRankings.marketKey,
    locationName: schema.serpRankings.locationName,
    primaryMarket: schema.serpRankings.primaryMarket,
    checkedAt: schema.serpRankings.checkedAt,
  };
  const vitalsColumns = {
    url: schema.webVitals.url,
    source: schema.webVitals.source,
    scope: schema.webVitals.scope,
    device: schema.webVitals.device,
    status: schema.webVitals.status,
    percentile: schema.webVitals.percentile,
    tbt: schema.webVitals.tbt,
    lcp: schema.webVitals.lcp,
    inp: schema.webVitals.inp,
    cls: schema.webVitals.cls,
    rating: schema.webVitals.rating,
    measuredAt: schema.webVitals.measuredAt,
  };

  const [
    rankings,
    rankingsBefore,
    vitals,
    vitalsBefore,
    citations,
    llmUsage,
    searchConsole,
    referringDomains,
    leadAttempts,
    growth,
  ] = await Promise.all([
    db
      .select(rankingColumns)
      .from(schema.serpRankings)
      .where(
        and(
          eq(schema.serpRankings.clientId, clientId),
          gte(schema.serpRankings.checkedAt, from),
          lt(schema.serpRankings.checkedAt, to),
        ),
      ),
    db
      .select(rankingColumns)
      .from(schema.serpRankings)
      .where(
        and(eq(schema.serpRankings.clientId, clientId), lt(schema.serpRankings.checkedAt, from)),
      )
      .orderBy(desc(schema.serpRankings.checkedAt))
      .limit(BEFORE_LIMIT),
    db
      .select(vitalsColumns)
      .from(schema.webVitals)
      .where(
        and(
          eq(schema.webVitals.clientId, clientId),
          gte(schema.webVitals.measuredAt, from),
          lt(schema.webVitals.measuredAt, to),
        ),
      ),
    db
      .select(vitalsColumns)
      .from(schema.webVitals)
      .where(
        and(
          eq(schema.webVitals.clientId, clientId),
          eq(schema.webVitals.status, "measured"),
          lt(schema.webVitals.measuredAt, from),
        ),
      )
      .orderBy(desc(schema.webVitals.measuredAt))
      .limit(BEFORE_LIMIT),
    db
      .select({
        query: schema.aeoCitations.query,
        platform: schema.aeoCitations.platform,
        cited: schema.aeoCitations.cited,
        citedUrl: schema.aeoCitations.citedUrl,
        competitorCited: schema.aeoCitations.competitorCited,
        checkedAt: schema.aeoCitations.checkedAt,
      })
      .from(schema.aeoCitations)
      .where(
        and(
          eq(schema.aeoCitations.clientId, clientId),
          gte(schema.aeoCitations.checkedAt, from),
          lt(schema.aeoCitations.checkedAt, to),
        ),
      ),
    db
      .select({ module: schema.llmUsage.module, cost: schema.llmUsage.cost })
      .from(schema.llmUsage)
      .where(
        and(
          eq(schema.llmUsage.clientId, clientId),
          gte(schema.llmUsage.timestamp, from),
          lt(schema.llmUsage.timestamp, to),
        ),
      ),
    orUnmigrated("search_console_daily", loadOwnSearchConsole(client, period)),
    orUnmigrated(
      "referring_domain_snapshots",
      loadReferringDomains(clientId, client.domain, period),
    ),
    loadLeadAttempts(row, period),
    loadGrowth(clientId, period),
  ]);

  return {
    client,
    period,
    generatedAt: now,
    rankings,
    rankingsBefore,
    vitals,
    vitalsBefore,
    citations,
    llmUsage,
    searchConsole,
    referringDomains,
    leadAttempts,
    growth,
  };
}

export interface OutcomeSnapshot {
  report: OutcomeReport;
  markdown: string;
  storedAt: string;
}

interface SnapshotMetadata {
  kind: "outcome_report";
  periodFrom: string;
  periodTo: string;
  report: OutcomeReport;
  markdown: string;
  /** Sections that failed to load and wait for a repair. Absent on older snapshots. */
  failedSections?: RepairableSection[];
  repairedAt?: string;
}

function isSnapshotMetadata(value: unknown): value is SnapshotMetadata {
  const m = value as Partial<SnapshotMetadata> | null;
  return !!m && m.kind === "outcome_report" && typeof m.markdown === "string" && !!m.report;
}

export interface SnapshotResult {
  created: boolean;
  /** Sections a repair filled in. */
  repaired: RepairableSection[];
}

/**
 * Replace the sections of a stored snapshot that failed to load and load now.
 * Every other section stays as it was stored. Nothing is written when none
 * recovered, and a concurrent repair of the same row makes this one a no-op.
 */
async function repairSnapshot(
  row: { id: string; metadata: unknown },
  clientId: string,
  period: { from: Date; to: Date },
  now: Date,
): Promise<RepairableSection[]> {
  if (!isSnapshotMetadata(row.metadata)) return [];
  const stored = row.metadata;
  const failed = stored.failedSections ?? [];
  if (failed.length === 0) return [];

  const input = await loadOutcomeReportInput(clientId, period, now);
  if (!input) return [];
  const stillFailed = failedSections(input);
  const repaired = failed.filter((name) => !stillFailed.includes(name));
  if (repaired.length === 0) return [];

  const fresh = buildOutcomeReport(input);
  const report: OutcomeReport = { ...stored.report };
  if (repaired.includes("leads")) {
    report.leads = fresh.leads;
    // The funnel shows the same form attempts.
    report.funnel = fresh.funnel;
  }
  if (repaired.includes("searchConsole")) report.searchConsole = fresh.searchConsole;
  if (repaired.includes("referringDomains")) report.referringDomains = fresh.referringDomains;
  const metadata: SnapshotMetadata = {
    ...stored,
    report,
    markdown: renderOutcomeReportMarkdown(report),
    failedSections: failed.filter((name) => !repaired.includes(name)),
    repairedAt: now.toISOString(),
  };
  const updated = await getDb()
    .update(schema.jobExecutions)
    .set({ metadata })
    .where(
      and(
        eq(schema.jobExecutions.id, row.id),
        sql`${schema.jobExecutions.metadata}->'failedSections' = ${JSON.stringify(failed)}::jsonb`,
      ),
    )
    .returning({ id: schema.jobExecutions.id });
  return updated.length > 0 ? repaired : [];
}

/**
 * Store the snapshot for one client and period, once. When it exists, only its
 * failed sections are repaired. `repairOnly` never creates one.
 */
export async function persistOutcomeSnapshot(
  clientId: string,
  period: { from: Date; to: Date },
  now: Date = new Date(),
  options: { repairOnly?: boolean } = {},
): Promise<SnapshotResult> {
  const db = getDb();
  const periodFrom = period.from.toISOString();
  const [existing] = await db
    .select({ id: schema.jobExecutions.id, metadata: schema.jobExecutions.metadata })
    .from(schema.jobExecutions)
    .where(
      and(
        eq(schema.jobExecutions.jobName, OUTCOME_SNAPSHOT_JOB),
        eq(schema.jobExecutions.clientId, clientId),
        sql`${schema.jobExecutions.metadata}->>'periodFrom' = ${periodFrom}`,
      ),
    )
    .limit(1);
  if (existing) {
    return { created: false, repaired: await repairSnapshot(existing, clientId, period, now) };
  }
  if (options.repairOnly) return { created: false, repaired: [] };

  const input = await loadOutcomeReportInput(clientId, period, now);
  if (!input) return { created: false, repaired: [] };
  const report = buildOutcomeReport(input);
  const metadata: SnapshotMetadata = {
    kind: "outcome_report",
    periodFrom,
    periodTo: period.to.toISOString(),
    report,
    markdown: renderOutcomeReportMarkdown(report),
    failedSections: failedSections(input),
  };
  await db.insert(schema.jobExecutions).values({
    jobName: OUTCOME_SNAPSHOT_JOB,
    clientId,
    status: "completed",
    startedAt: now,
    completedAt: now,
    durationMs: 0,
    metadata,
  });
  return { created: true, repaired: [] };
}

export async function loadLatestOutcomeSnapshot(clientId: string): Promise<OutcomeSnapshot | null> {
  const [row] = await getDb()
    .select({ metadata: schema.jobExecutions.metadata, startedAt: schema.jobExecutions.startedAt })
    .from(schema.jobExecutions)
    .where(
      and(
        eq(schema.jobExecutions.jobName, OUTCOME_SNAPSHOT_JOB),
        eq(schema.jobExecutions.clientId, clientId),
      ),
    )
    .orderBy(desc(schema.jobExecutions.startedAt))
    .limit(1);
  if (!row || !isSnapshotMetadata(row.metadata)) return null;
  return {
    report: row.metadata.report,
    markdown: row.metadata.markdown,
    storedAt: row.startedAt.toISOString(),
  };
}
