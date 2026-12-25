/* L9_META
 * layer: reporting
 * role: client_growth_report_data
 * status: active
 * version: 1.0.0
 */

/** Reads what `growth-report.ts` reports: one client, one period, no writes. */

import { and, desc, eq, gte, inArray, isNotNull, lt, lte, sql } from "drizzle-orm";
import { getDb, schema } from "../core/database/index.js";
import { releaseCandidateSql, unreleasedSql } from "../intelligence/release-candidates.js";
import { engagementCoverage } from "../modules/behavior-intelligence/engagement-store.js";
import type {
  ChangeObservations,
  EngagementObservations,
  GrowthInput,
  LinkObservation,
} from "./growth-report.js";

type Period = { from: Date; to: Date };
const DAY_MS = 86_400_000;
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
/** How far back a verdict is still news. */
const VERDICT_DAYS = 28;
const MAX_VERDICTS = 20;

export async function loadEngagement(
  clientId: string,
  period: Period,
): Promise<EngagementObservations> {
  const { pageEngagement } = schema;
  const first = isoDay(period.from);
  const last = isoDay(new Date(period.to.getTime() - 1));
  const [rows, coverage] = await Promise.all([
    getDb()
      .select()
      .from(pageEngagement)
      .where(
        and(
          eq(pageEngagement.clientId, clientId),
          gte(pageEngagement.measuredOn, first),
          lte(pageEngagement.measuredOn, last),
        ),
      ),
    engagementCoverage(clientId, first),
  ]);
  return {
    rows,
    coverage: coverage.filter(({ measuredOn }) => measuredOn <= last),
    days: Math.round((Date.parse(last) - Date.parse(first)) / DAY_MS) + 1,
  };
}

export async function loadLinks(clientId: string): Promise<LinkObservation[]> {
  const { linkProspects } = schema;
  const rows = await getDb()
    .select({
      site: linkProspects.referringDomain,
      page: linkProspects.targetUrl,
      targetPage: linkProspects.targetPage,
      status: linkProspects.status,
      state: linkProspects.linkState,
      evidence: linkProspects.linkEvidence,
      firstSeen: linkProspects.linkFirstSeen,
      lastSeen: linkProspects.linkLastSeen,
      checkedAt: linkProspects.linkCheckedAt,
      draftedAt: linkProspects.draftedAt,
    })
    .from(linkProspects)
    .where(and(eq(linkProspects.clientId, clientId), isNotNull(linkProspects.referringDomain)));
  return rows.map(({ site, evidence, ...row }) => {
    const rel = (evidence as { rel?: unknown } | null)?.rel;
    return {
      ...row,
      site: site ?? "",
      rel: Array.isArray(rel) ? rel.filter((value) => typeof value === "string") : [],
    };
  });
}

async function loadChanges(clientId: string, period: Period): Promise<ChangeObservations> {
  const { actionLog, intelligenceExperiments } = schema;
  const db = getDb();
  const count = (where: ReturnType<typeof and>) =>
    db.select({ n: sql<number>`count(*)::int` }).from(actionLog).where(where);
  const mine = eq(actionLog.clientId, clientId);
  const [waiting, accepted, released, experiments] = await Promise.all([
    count(and(mine, eq(actionLog.status, "pending_approval"))),
    count(and(mine, releaseCandidateSql(), unreleasedSql(actionLog.metadata))),
    count(
      and(
        mine,
        eq(actionLog.status, "approved"),
        gte(actionLog.executedAt, period.from),
        lt(actionLog.executedAt, period.to),
        sql`jsonb_typeof(${actionLog.metadata} -> 'release') = 'object'`,
      ),
    ),
    db
      .select()
      .from(intelligenceExperiments)
      .where(
        and(
          eq(intelligenceExperiments.clientId, clientId),
          inArray(intelligenceExperiments.status, ["measuring", "measured", "inconclusive"]),
        ),
      )
      .orderBy(desc(intelligenceExperiments.measurementEnd)),
  ]);
  const since = new Date(period.to.getTime() - VERDICT_DAYS * DAY_MS);
  return {
    waitingForApproval: waiting[0]?.n ?? 0,
    waitingForRelease: accepted[0]?.n ?? 0,
    releasedInPeriod: released[0]?.n ?? 0,
    measuring: experiments.filter(({ status }) => status === "measuring").length,
    verdicts: experiments
      .filter(
        ({ status, measurementEnd, result }) =>
          status !== "measuring" &&
          measurementEnd >= since &&
          measurementEnd < period.to &&
          // A window closed because its release was taken back measured nothing.
          (result as { withdrawn?: unknown } | null)?.withdrawn === undefined,
      )
      .slice(0, MAX_VERDICTS)
      .map((experiment) => {
        const result = (experiment.result ?? {}) as {
          verdict?: string;
          learnings?: string;
          comparison?: { sampleCountBaseline?: number; sampleCountMeasured?: number };
        };
        const { sampleCountBaseline: before, sampleCountMeasured: after } = result.comparison ?? {};
        return {
          metric: experiment.targetMetric,
          entity: experiment.entityId,
          verdict: result.verdict ?? experiment.status,
          learnings: result.learnings ?? "",
          releasedAt: experiment.baselineEnd,
          measuredTo: experiment.measurementEnd,
          samples: before === undefined || after === undefined ? null : ([before, after] as const),
        };
      }),
  };
}

export async function loadGrowth(
  clientId: string,
  period: Period,
): Promise<Pick<GrowthInput, "engagement" | "links" | "changes">> {
  const [engagement, links, changes] = await Promise.all([
    loadEngagement(clientId, period),
    loadLinks(clientId),
    loadChanges(clientId, period),
  ]);
  return { engagement, links, changes };
}
