/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Where a day of engagement is kept: one `page_engagement` row per page, and one
 * coverage record for the day.
 *
 * The coverage record is what tells "nobody came" from "nobody looked". Without it a
 * day without rows can be a quiet day, a failed read or a job that never ran. It is an
 * append-only `job_executions` row, as the live link graph's is, so it needs no table.
 *
 * Both are written in one transaction: a day is covered only when its rows are in.
 */

import { and, desc, eq, gte, sql } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";

export const ENGAGEMENT_COVERAGE_JOB = "behavior:pull-engagement:coverage";

/** Sessions that started on a page, of one channel and device. */
export interface LandingSegment {
  /** PostHog's channel type, or null when it named none. */
  readonly channel: string | null;
  readonly device: string | null;
  readonly sessions: number;
  /** Of those, the sessions with a CTA click or form attempt. */
  readonly acted: number;
}

export interface EngagementCoverage {
  /** The complete UTC day, YYYY-MM-DD. */
  readonly measuredOn: string;
  readonly readAt: string;
  readonly pages: number;
  /** The day has more pages or segments than were read. */
  readonly truncated: boolean;
}

export type EngagementDayRow = Omit<
  typeof schema.pageEngagement.$inferInsert,
  "id" | "clientId" | "period" | "measuredOn" | "computedAt"
>;

function coverageFrom(metadata: unknown): EngagementCoverage | null {
  const row = metadata as ({ kind?: unknown } & Partial<EngagementCoverage>) | null;
  return row?.kind === "engagement_coverage" &&
    typeof row.measuredOn === "string" &&
    typeof row.readAt === "string" &&
    typeof row.pages === "number" &&
    typeof row.truncated === "boolean"
    ? {
        measuredOn: row.measuredOn,
        readAt: row.readAt,
        pages: row.pages,
        truncated: row.truncated,
      }
    : null;
}

/** The newest coverage record of each day from `since` on, newest day first. */
export async function engagementCoverage(
  clientId: string,
  since: string,
): Promise<EngagementCoverage[]> {
  const rows = await getDb()
    .select({ metadata: schema.jobExecutions.metadata })
    .from(schema.jobExecutions)
    .where(
      and(
        eq(schema.jobExecutions.jobName, ENGAGEMENT_COVERAGE_JOB),
        eq(schema.jobExecutions.clientId, clientId),
        // A record is never older than the day it is of.
        gte(schema.jobExecutions.startedAt, new Date(`${since}T00:00:00.000Z`)),
      ),
    )
    .orderBy(desc(schema.jobExecutions.startedAt));
  const newest = new Map<string, EngagementCoverage>();
  for (const { metadata } of rows) {
    const coverage = coverageFrom(metadata);
    if (coverage && coverage.measuredOn >= since && !newest.has(coverage.measuredOn)) {
      newest.set(coverage.measuredOn, coverage);
    }
  }
  return [...newest.values()].sort((a, b) => b.measuredOn.localeCompare(a.measuredOn));
}

/** Store a day, or correct it when it was read before. */
export async function saveEngagementDay(
  clientId: string,
  coverage: EngagementCoverage,
  rows: readonly EngagementDayRow[],
): Promise<void> {
  const { pageEngagement, jobExecutions } = schema;
  const { measuredOn } = coverage;
  const readAt = new Date(coverage.readAt);
  await getDb().transaction(async (tx) => {
    for (const row of rows) {
      const values = { ...row, clientId, period: measuredOn, measuredOn, computedAt: readAt };
      await tx
        .insert(pageEngagement)
        .values(values)
        .onConflictDoUpdate({
          target: [pageEngagement.clientId, pageEngagement.pagePath, pageEngagement.measuredOn],
          set: values,
          // Two reads at once: the older answer never replaces the newer one.
          setWhere: sql`${pageEngagement.computedAt} <= excluded.computed_at`,
        });
    }
    await tx.insert(jobExecutions).values({
      jobName: ENGAGEMENT_COVERAGE_JOB,
      clientId,
      status: "completed",
      startedAt: readAt,
      completedAt: readAt,
      durationMs: 0,
      metadata: { kind: "engagement_coverage", ...coverage },
    });
  });
}
