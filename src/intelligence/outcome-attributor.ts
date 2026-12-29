/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Outcome Attributor (ADR-0016)
 *
 * The Measure→Learn half of the loop, and the half that actually makes the bot
 * self-improving rather than merely busy.
 *
 * An SEO change has no observable effect at the moment it ships. It has a
 * baseline window before and a measurement window after, and "did it work?" is
 * only a real question once both windows have closed. So every action that took
 * effect opens an experiment, and a separate scheduled pass measures the ones
 * whose window has ended. A change to the client's site takes effect when
 * Website-Bot releases it, never when it was proposed or approved.
 *
 * Results land on the EXISTING `action_outcomes` row (measuredAt / success /
 * learnings). That is not incidental: `src/services/memory.ts` already promotes
 * exactly those rows into governed cross-agent memory, so writing them here
 * closes the loop through the pipeline that exists instead of building a second
 * one beside it.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { and, asc, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { getDb, schema } from "../core/database/index.js";
import { createModuleLogger } from "../core/logger.js";
import { firstCitationRunSql } from "../modules/aeo-geo/citation-run-store.js";
import { currentPrimaryMarketSql, rankingMarketKeySql } from "../services/search-markets.js";
import {
  compareGrowth,
  type GrowthTargetMetric,
  growthDataSettled,
  isGrowthTarget,
} from "./growth-comparison.js";
import { applyVerdictToOpportunity, type OpportunityStatus } from "./lifecycle.js";
import { releaseConfirmedSql, requiresSiteReleaseSql } from "./release-stamp.js";
import { asNumber } from "./signal-extractor.js";
import {
  compareVitals,
  isVitalTarget,
  VITALS_MIN_READINGS,
  type VitalsBasis,
  type VitalTargetMetric,
} from "./vitals-comparison.js";

const logger = createModuleLogger("intelligence:attribution");

export type TargetMetric =
  | "serp_position"
  | "page_exit_rate"
  | "aeo_citation_rate"
  | GrowthTargetMetric
  | VitalTargetMetric;

export interface WindowSpec {
  readonly baselineStart: Date;
  readonly baselineEnd: Date;
  readonly measurementStart: Date;
  readonly measurementEnd: Date;
}

const DAY_MS = 86_400_000;

/**
 * Windows around an execution instant: `baselineDays` before, `measurementDays`
 * after. The baseline ends AT execution — including the change's own day in the
 * baseline is how a fix gets credited with the damage it repaired.
 */
export function buildWindows(
  executedAt: Date,
  baselineDays: number,
  measurementDays: number,
): WindowSpec {
  const executedMs = executedAt.getTime();
  return {
    baselineStart: new Date(executedMs - baselineDays * DAY_MS),
    baselineEnd: executedAt,
    measurementStart: executedAt,
    measurementEnd: new Date(executedMs + measurementDays * DAY_MS),
  };
}

export interface MetricComparison {
  readonly baseline: number | null;
  readonly measured: number | null;
  readonly delta: number | null;
  readonly sampleCountBaseline: number;
  readonly sampleCountMeasured: number;
  /** Checks that read the results and did not find the client in them. No average includes them. */
  readonly unrankedBaseline?: number;
  readonly unrankedMeasured?: number;
  /** Vitals only: the one source, device and pair of releases the numbers are of. */
  readonly basis?: VitalsBasis;
  /** Another explanation the numbers do not rule out. It allows no verdict. */
  readonly confounder?: string;
}

export type ExperimentVerdict = "improved" | "declined" | "unchanged" | "inconclusive";

export interface MetricRules {
  readonly lowerIsBetter: boolean;
  readonly minSamples: number;
  readonly minRelativeChange: number;
  readonly minRiseFromZero?: number;
}

/**
 * Judge a comparison.
 *
 * `lowerIsBetter` is true for SERP position and exit rate (position 3 beats
 * position 9) and false for citation rate. Thin samples return `inconclusive`
 * rather than a verdict — recording "it worked" off two data points would poison
 * the memory the next cycle reasons from, which is worse than recording nothing.
 *
 * An unranked check has no position, so an average leaves it out: a page that fell
 * out of the results on most days can still average better on the rest. Unranked
 * checks after the change therefore allow no verdict, and unranked checks before it
 * allow only `improved` (the real baseline was worse than its average).
 *
 * Nothing is a percentage of 0, so a change from 0 is judged only for a metric that
 * says how large a rise from it counts (`minRiseFromZero`, in its own unit).
 */
export function judgeComparison(
  comparison: MetricComparison,
  options: MetricRules,
): ExperimentVerdict {
  const { baseline, measured } = comparison;
  if (baseline === null || measured === null) return "inconclusive";
  if (
    comparison.sampleCountBaseline < options.minSamples ||
    comparison.sampleCountMeasured < options.minSamples
  ) {
    return "inconclusive";
  }
  if (comparison.confounder) return "inconclusive";
  if ((comparison.unrankedMeasured ?? 0) > 0) return "inconclusive";
  if (baseline === 0) {
    if (measured === 0) return "unchanged";
    const { minRiseFromZero } = options;
    if (minRiseFromZero === undefined || measured < minRiseFromZero) return "inconclusive";
    return options.lowerIsBetter ? "declined" : "improved";
  }

  const relative = (measured - baseline) / Math.abs(baseline);
  const changed = Math.abs(relative) >= options.minRelativeChange;
  const improved = changed && (options.lowerIsBetter ? relative < 0 : relative > 0);
  if (improved) return "improved";
  if ((comparison.unrankedBaseline ?? 0) > 0) return "inconclusive";
  return changed ? "declined" : "unchanged";
}

const METRIC_RULES: Readonly<Record<TargetMetric, MetricRules>> = {
  serp_position: { lowerIsBetter: true, minSamples: 3, minRelativeChange: 0.05 },
  page_exit_rate: { lowerIsBetter: true, minSamples: 2, minRelativeChange: 0.05 },
  // A client no engine cites starts at 0, so the rise from 0 is the usual success.
  // Ten points is the step the `citation_rate_down` signal reads as a real change.
  aeo_citation_rate: {
    lowerIsBetter: false,
    minSamples: 3,
    minRelativeChange: 0.1,
    minRiseFromZero: 10,
  },
  // Samples are stored days, and `compareGrowth` has floors of its own in clicks and
  // impressions. A release's first two weeks are too few days for either.
  page_search_ctr: { lowerIsBetter: false, minSamples: 10, minRelativeChange: 0.1 },
  page_search_clicks: { lowerIsBetter: false, minSamples: 10, minRelativeChange: 0.2 },
  // Links first seen on other sites' pages, per four weeks. Samples are weekly checks.
  // One new link is an event and not a result.
  verified_backlinks: {
    lowerIsBetter: false,
    minSamples: 1,
    minRelativeChange: 0.5,
    minRiseFromZero: 2,
  },
  // Samples are visits that landed on the page. No action before is a real 0.
  landing_action_rate: {
    lowerIsBetter: false,
    minSamples: 50,
    minRelativeChange: 0.1,
    minRiseFromZero: 0.01,
  },
  page_lcp: { lowerIsBetter: true, minSamples: VITALS_MIN_READINGS, minRelativeChange: 0.1 },
  page_inp: { lowerIsBetter: true, minSamples: VITALS_MIN_READINGS, minRelativeChange: 0.1 },
  page_cls: { lowerIsBetter: true, minSamples: VITALS_MIN_READINGS, minRelativeChange: 0.1 },
};

/** Human-readable learning, written to `action_outcomes.learnings`. */
export function summarizeExperiment(input: {
  hypothesis: string;
  targetMetric: TargetMetric;
  entityId: string;
  verdict: ExperimentVerdict;
  comparison: MetricComparison;
}): string {
  const { baseline, measured, delta } = input.comparison;
  const deltaText = delta === null ? "n/a" : round(delta);
  const numbers =
    baseline !== null && measured !== null
      ? `${round(baseline)} → ${round(measured)} (Δ ${deltaText})${describeBasis(input.comparison)}`
      : "insufficient data";

  // What people do in Google and on a page has many causes, and a release is one of them.
  // These say what followed it and never that it was the reason (ADR-0028, decision 6).
  if (isGrowthTarget(input.targetMetric) && input.verdict !== "inconclusive") {
    const moved = {
      improved: "improved",
      declined: "got worse",
      unchanged: "did not change noticeably",
    }[input.verdict];
    return (
      `AFTER THE RELEASE: ${input.targetMetric} on ${input.entityId} ${moved}: ${numbers}. ` +
      `What was expected: ${input.hypothesis} This followed the change; it does not prove the change caused it.`
    );
  }

  switch (input.verdict) {
    case "improved":
      return `CONFIRMED: ${input.hypothesis} ${input.targetMetric} on ${input.entityId} improved: ${numbers}.`;
    case "declined":
      return `REFUTED: ${input.hypothesis} ${input.targetMetric} on ${input.entityId} moved the wrong way: ${numbers}. Do not repeat this remedy for the same symptom without a different rationale.`;
    case "unchanged":
      return `NO EFFECT: ${input.hypothesis} ${input.targetMetric} on ${input.entityId} was flat: ${numbers}. The remedy is not the lever for this symptom.`;
    default:
      return `INCONCLUSIVE: ${input.targetMetric} on ${input.entityId} ${whyInconclusive(input.comparison)} (${numbers}). No learning recorded.`;
  }
}

function describeBasis({ basis }: MetricComparison): string {
  return basis ? ` in ${basis.source} readings on ${basis.device}` : "";
}

function whyInconclusive(comparison: MetricComparison): string {
  if (comparison.confounder) return `cannot be credited to the change: ${comparison.confounder}`;
  const before = comparison.unrankedBaseline ?? 0;
  const after = comparison.unrankedMeasured ?? 0;
  return before + after > 0
    ? `was not in the results on ${before} check(s) before and ${after} after, so its average cannot be compared`
    : "had too little data to judge";
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** The windows as UTC text, for `timestamp` columns, which hold UTC. */
export function utcWindows(windows: WindowSpec): Record<keyof WindowSpec, string> {
  return {
    baselineStart: windows.baselineStart.toISOString(),
    baselineEnd: windows.baselineEnd.toISOString(),
    measurementStart: windows.measurementStart.toISOString(),
    measurementEnd: windows.measurementEnd.toISOString(),
  };
}

// ─── Measurement queries ─────────────────────────────────────────────────────

async function compareMetric(
  metric: Exclude<TargetMetric, VitalTargetMetric | GrowthTargetMetric>,
  clientId: string,
  entityId: string,
  windows: WindowSpec,
  marketKey: string | null,
): Promise<MetricComparison> {
  const db = getDb();

  // Positions are read in one search market: the one the opportunity was about, else
  // the client's current primary one. When the primary one changed inside the
  // windows, one of them has no sample and the experiment is inconclusive: two places are not a before and an after.
  //
  // Exit rates were once read from an event property PostHog does not send, and
  // stored as 0 for every page. Such rows look like a page nobody leaves, so they
  // must not be anyone's baseline. That reader could never store more than 0, and
  // every day with traffic has a page people leave from, so a client's first rate
  // above 0 marks where its real readings begin; a 0 after it is a real 0.
  //
  // A sample is a day, and it counts by the day it is OF, not by when it was read: the
  // reading taken the morning after a release is of the day before it. The day of the
  // release is half of each and belongs to neither window. A row from before
  // `measured_on` covered the 24 hours before it was read and is one sample per day
  // too, however often the job ran.
  // As UTC text: the driver writes a Date in the process's own time zone, and a
  // `timestamp` column drops the offset that would say so.
  const utc = utcWindows(windows);
  const expression = {
    serp_position: sql`
      SELECT
        avg(position)   FILTER (WHERE checked_at >= ${windows.baselineStart} AND checked_at < ${windows.baselineEnd}) AS baseline,
        count(position) FILTER (WHERE checked_at >= ${windows.baselineStart} AND checked_at < ${windows.baselineEnd}) AS baseline_samples,
        count(*)        FILTER (WHERE position IS NULL AND checked_at >= ${windows.baselineStart} AND checked_at < ${windows.baselineEnd}) AS baseline_unranked,
        avg(position)   FILTER (WHERE checked_at >= ${windows.measurementStart} AND checked_at <= ${windows.measurementEnd}) AS measured,
        count(position) FILTER (WHERE checked_at >= ${windows.measurementStart} AND checked_at <= ${windows.measurementEnd}) AS measured_samples,
        count(*)        FILTER (WHERE position IS NULL AND checked_at >= ${windows.measurementStart} AND checked_at <= ${windows.measurementEnd}) AS measured_unranked
      FROM serp_rankings
      WHERE client_id = ${clientId}::uuid AND keyword = ${entityId}
        AND ${rankingMarketKeySql()} = ${marketKey ?? currentPrimaryMarketSql(clientId)}
    `,
    page_exit_rate: sql`
      WITH days AS (
        SELECT DISTINCT ON (coalesce(measured_on, computed_at::date))
               exit_rate,
               coalesce(measured_on::timestamp, computed_at) AS starts,
               coalesce(measured_on::timestamp + interval '1 day', computed_at) AS ends
        FROM page_engagement
        WHERE client_id = ${clientId}::uuid AND page_path = ${entityId} AND exit_rate IS NOT NULL
          AND computed_at >= (
            SELECT min(computed_at) FROM page_engagement
            WHERE client_id = ${clientId}::uuid AND exit_rate > 0
          )
        ORDER BY coalesce(measured_on, computed_at::date), measured_on NULLS LAST, computed_at DESC
      )
      SELECT
        avg(exit_rate) FILTER (WHERE starts >= ${utc.baselineStart} AND starts < ${utc.baselineEnd} AND ends <= ${utc.baselineEnd}) AS baseline,
        count(*)       FILTER (WHERE starts >= ${utc.baselineStart} AND starts < ${utc.baselineEnd} AND ends <= ${utc.baselineEnd}) AS baseline_samples,
        avg(exit_rate) FILTER (WHERE starts >= ${utc.measurementStart} AND ends <= ${utc.measurementEnd}) AS measured,
        count(*)       FILTER (WHERE starts >= ${utc.measurementStart} AND ends <= ${utc.measurementEnd}) AS measured_samples
      FROM days
    `,
    // Only questions asked in both windows are compared: a rate over other questions
    // is another measurement. Rows older than the client's first recorded run were
    // matched differently and compare with nothing after it.
    aeo_citation_rate: sql`
      WITH checks AS (
        SELECT query, cited,
               checked_at >= ${windows.baselineStart} AND checked_at < ${windows.baselineEnd} AS before,
               checked_at >= ${windows.measurementStart} AND checked_at <= ${windows.measurementEnd} AS after
        FROM aeo_citations
        WHERE client_id = ${clientId}::uuid AND platform = ${entityId}
          AND checked_at >= coalesce(${firstCitationRunSql(clientId)}, '-infinity')
      ),
      shared AS (
        SELECT query FROM checks GROUP BY query HAVING bool_or(before) AND bool_or(after)
      )
      SELECT
        100.0 * count(*) FILTER (WHERE cited AND before) / NULLIF(count(*) FILTER (WHERE before), 0) AS baseline,
        count(*) FILTER (WHERE before) AS baseline_samples,
        100.0 * count(*) FILTER (WHERE cited AND after) / NULLIF(count(*) FILTER (WHERE after), 0) AS measured,
        count(*) FILTER (WHERE after) AS measured_samples
      FROM checks JOIN shared USING (query)
    `,
  }[metric];

  const result = await db.execute(expression);
  const row = ((result as unknown as { rows: Record<string, unknown>[] }).rows ?? [])[0] ?? {};

  const baseline = asNumber(row.baseline);
  const measured = asNumber(row.measured);
  return {
    baseline,
    measured,
    delta: baseline !== null && measured !== null ? measured - baseline : null,
    sampleCountBaseline: asNumber(row.baseline_samples) ?? 0,
    sampleCountMeasured: asNumber(row.measured_samples) ?? 0,
    unrankedBaseline: asNumber(row.baseline_unranked) ?? 0,
    unrankedMeasured: asNumber(row.measured_unranked) ?? 0,
  };
}

// ─── Experiment lifecycle ────────────────────────────────────────────────────

export interface OpenExperimentInput {
  readonly clientId: string;
  /** Null when no decision stands behind the action (a surpass-plan proposal). */
  readonly decisionId: string | null;
  readonly actionOutcomeId: string | null;
  readonly hypothesis: string;
  readonly targetMetric: TargetMetric;
  readonly entityType: string;
  readonly entityId: string;
  /** The release instant: when the action took effect. */
  readonly executedAt: Date;
  /** The release that shipped it. Kept on the row: one release, one experiment. */
  readonly releaseContractId: string;
  readonly baselineDays: number;
  readonly measurementDays: number;
}

/**
 * Open the attribution window around the instant an action took effect.
 *
 * Pass `db` a transaction to commit the window together with the caller's own
 * writes; by default it is written on the shared connection.
 */
export async function openExperiment(
  input: OpenExperimentInput,
  db: Pick<ReturnType<typeof getDb>, "insert"> = getDb(),
): Promise<string> {
  const windows = buildWindows(input.executedAt, input.baselineDays, input.measurementDays);

  const [row] = await db
    .insert(schema.intelligenceExperiments)
    .values({
      clientId: input.clientId,
      decisionId: input.decisionId,
      actionOutcomeId: input.actionOutcomeId,
      hypothesis: input.hypothesis,
      targetMetric: input.targetMetric,
      entityType: input.entityType,
      entityId: input.entityId,
      baselineStart: windows.baselineStart,
      baselineEnd: windows.baselineEnd,
      measurementStart: windows.measurementStart,
      measurementEnd: windows.measurementEnd,
      status: "measuring",
      result: { release_contract_id: input.releaseContractId },
    })
    .returning({ id: schema.intelligenceExperiments.id });

  logger.info(
    {
      experimentId: row.id,
      clientId: input.clientId,
      metric: input.targetMetric,
      measurementEnd: windows.measurementEnd.toISOString(),
    },
    "Attribution window opened",
  );
  return row.id;
}

export interface MeasuredExperiment {
  readonly experimentId: string;
  readonly verdict: ExperimentVerdict;
  readonly comparison: MetricComparison;
  readonly learnings: string;
  /**
   * Status the opportunity behind this experiment moved to, or null when there
   * was nothing to move (no linked decision, an inconclusive verdict, or an
   * opportunity already in a terminal state).
   */
  readonly opportunityStatus: OpportunityStatus | null;
}

/** The release an experiment row belongs to, to carry over when `result` is rewritten. */
function releaseOf(result: unknown): { release_contract_id?: string } {
  const id = (result as { release_contract_id?: unknown } | null)?.release_contract_id;
  return typeof id === "string" ? { release_contract_id: id } : {};
}

/**
 * The search market an opportunity's keyword was found in, or null for the client's
 * primary one. A keyword found in several places is judged in the primary one when
 * that is among them.
 */
export function marketOfOpportunity(row: {
  targetKeyword: string | null;
  evidence: unknown;
}): string | null {
  const signals = (row.evidence as { signals?: unknown } | null)?.signals;
  if (!row.targetKeyword || !Array.isArray(signals)) return null;
  const about = signals
    .map((signal) => (signal as { evidence?: Record<string, unknown> } | null)?.evidence)
    .filter((evidence) => evidence?.keyword === row.targetKeyword);
  if (about.some((evidence) => evidence?.primary_market !== false)) return null;
  const key = about[0]?.market_key;
  return typeof key === "string" ? key : null;
}

/** The same for the opportunity behind a decision. Rows are per run, so its evidence is fixed. */
async function marketOfDecision(decisionId: string | null): Promise<string | null> {
  if (!decisionId) return null;
  const { intelligenceDecisions, intelligenceOpportunities } = schema;
  const [row] = await getDb()
    .select({
      targetKeyword: intelligenceOpportunities.targetKeyword,
      evidence: intelligenceOpportunities.evidence,
    })
    .from(intelligenceDecisions)
    .innerJoin(
      intelligenceOpportunities,
      eq(intelligenceOpportunities.id, intelligenceDecisions.opportunityId),
    )
    .where(eq(intelligenceDecisions.id, decisionId))
    .limit(1);
  return row ? marketOfOpportunity(row) : null;
}

/**
 * Apply a verdict to every opportunity the experiment speaks for.
 *
 * One release can ship several proposals that aim at the same metric and entity.
 * They share one experiment, whose `decision_id` names only the proposal that
 * opened it; the others point at it from `metadata.experiment_id`. Without them,
 * a problem that was measured fixed would stay `actioned` until it expired.
 *
 * A finding about another search market is not covered: a position that rose in one
 * place says nothing about the other. It stays `actioned` until it expires.
 */
async function applyVerdictToCovered(
  experiment: { id: string; clientId: string; decisionId: string | null },
  verdict: ExperimentVerdict,
  marketKey: string | null,
): Promise<{ opportunityId: string; status: OpportunityStatus } | null> {
  const covered = await getDb()
    .select({
      id: schema.intelligenceDecisions.id,
      targetKeyword: schema.intelligenceOpportunities.targetKeyword,
      evidence: schema.intelligenceOpportunities.evidence,
    })
    .from(schema.intelligenceDecisions)
    .innerJoin(schema.actionLog, eq(schema.actionLog.id, schema.intelligenceDecisions.actionLogId))
    .leftJoin(
      schema.intelligenceOpportunities,
      eq(schema.intelligenceOpportunities.id, schema.intelligenceDecisions.opportunityId),
    )
    .where(
      and(
        eq(schema.actionLog.clientId, experiment.clientId),
        sql`${schema.actionLog.metadata} ->> 'experiment_id' = ${experiment.id}`,
      ),
    );

  const marketKeys = new Map(covered.map((row) => [row.id, marketOfOpportunity(row)]));

  let first: { opportunityId: string; status: OpportunityStatus } | null = null;
  for (const decisionId of new Set([experiment.decisionId, ...covered.map((row) => row.id)])) {
    if (decisionId !== experiment.decisionId && marketKeys.get(decisionId ?? "") !== marketKey)
      continue;
    const transition = await applyVerdictToOpportunity(decisionId, verdict);
    first ??= transition;
  }
  return first;
}

/** A remedy that was released, measured and did not work, with the learning it left. */
export interface FailedRemedy {
  readonly action: string;
  readonly learnings: string;
  readonly measuredOn: string;
}

/**
 * This client's remedies that failed, by the fingerprint of the finding they were for.
 *
 * A failed remedy reopens its finding, and a finding has one remedy: without this the next
 * run proposes the same change again. The latest verdict of a finding is the one that counts,
 * so a remedy that worked later is free again. As in `applyVerdictToCovered`, a verdict from
 * another search market says nothing about a finding that only shared its experiment.
 */
export async function loadFailedRemedies(clientId: string): Promise<Map<string, FailedRemedy>> {
  const { actionLog, intelligenceDecisions, intelligenceExperiments, intelligenceOpportunities } =
    schema;
  const rows = await getDb()
    .select({
      action: actionLog.action,
      decisionId: intelligenceDecisions.id,
      fingerprint: intelligenceOpportunities.fingerprint,
      targetKeyword: intelligenceOpportunities.targetKeyword,
      evidence: intelligenceOpportunities.evidence,
      experimentId: intelligenceExperiments.id,
      openedBy: intelligenceExperiments.decisionId,
      measurementEnd: intelligenceExperiments.measurementEnd,
      result: intelligenceExperiments.result,
    })
    .from(intelligenceExperiments)
    .innerJoin(
      actionLog,
      sql`${actionLog.metadata} ->> 'experiment_id' = ${intelligenceExperiments.id}::text`,
    )
    .innerJoin(intelligenceDecisions, eq(intelligenceDecisions.actionLogId, actionLog.id))
    .innerJoin(
      intelligenceOpportunities,
      eq(intelligenceOpportunities.id, intelligenceDecisions.opportunityId),
    )
    .where(
      and(
        eq(intelligenceExperiments.clientId, clientId),
        eq(intelligenceExperiments.status, "measured"),
      ),
    )
    .orderBy(desc(intelligenceExperiments.measurementEnd));

  const marketOf = new Map(
    rows
      .filter((row) => row.decisionId === row.openedBy)
      .map((row) => [row.experimentId, marketOfOpportunity(row)]),
  );
  const latest = new Map<string, FailedRemedy | null>();
  for (const row of rows) {
    if (latest.has(row.fingerprint)) continue;
    if (marketOfOpportunity(row) !== (marketOf.get(row.experimentId) ?? null)) continue;
    const { verdict, learnings } = row.result as { verdict?: string; learnings?: string };
    const failed = verdict === "declined" || verdict === "unchanged";
    latest.set(
      row.fingerprint,
      failed
        ? {
            action: row.action,
            learnings: learnings ?? "",
            measuredOn: row.measurementEnd.toISOString().slice(0, 10),
          }
        : null,
    );
  }
  return new Map([...latest].filter((entry): entry is [string, FailedRemedy] => entry[1] !== null));
}

/**
 * Close, without a verdict, windows opened for an action that never took effect,
 * and put the action back where approval and release still work.
 *
 * Nothing opens such a window any more, but windows opened when a proposal was
 * logged or approved are still counting down, and each would end in a verdict on
 * a change nobody shipped or a mail nobody sent — promoted to governed memory if
 * the number happened to move the right way.
 *
 * Their action rows read as executed, and the sweep reads only unclaimed approved
 * rows, so closing the window alone would strand them: a release stamped later
 * would never be measured. An `auto_executed` row goes back to the approval
 * queue, because nobody ever approved it; an approved one keeps its approval.
 * The opportunity stays `actioned`: its remedy is once more a live proposal.
 */
async function reopenUnreleasedActions(now: Date): Promise<void> {
  const { actionLog, intelligenceDecisions, intelligenceExperiments } = schema;
  const learnings =
    "INCONCLUSIVE: the action this window was opened for never took effect. No learning recorded.";
  const tookEffect = sql`(${requiresSiteReleaseSql(actionLog.action, actionLog.metadata)}
    AND ${releaseConfirmedSql(actionLog, now)})`;

  const closed = await getDb().transaction(async (tx) => {
    const windows = await tx
      .update(intelligenceExperiments)
      .set({ status: "inconclusive", result: { verdict: "inconclusive", learnings } })
      .where(
        and(
          eq(intelligenceExperiments.status, "measuring"),
          sql`EXISTS (
            SELECT 1
            FROM ${intelligenceDecisions}
            JOIN ${actionLog} ON ${actionLog.id} = ${intelligenceDecisions.actionLogId}
            WHERE ${intelligenceDecisions.id} = ${intelligenceExperiments.decisionId}
              AND NOT ${tookEffect}
          )`,
        ),
      )
      .returning({ decisionId: intelligenceExperiments.decisionId });

    const decisionIds = windows.flatMap((row) => row.decisionId ?? []);
    if (decisionIds.length === 0) return 0;

    await tx
      .update(actionLog)
      .set({
        status: sql`CASE WHEN ${actionLog.status} = 'auto_executed'
          THEN 'pending_approval' ELSE ${actionLog.status} END`,
        executedAt: null,
        executionResult: null,
        // The keys a site-change proposal carries today, for a row written before
        // it carried them: the approvals page needs `proposalOnly` to offer an
        // approval at all. What the row already says wins.
        metadata: sql`CASE WHEN ${requiresSiteReleaseSql(actionLog.action, actionLog.metadata)}
          THEN jsonb_build_object(
            'proposalOnly', true,
            'keyword', ${actionLog.metadata} -> 'target_keyword',
            'clientUrl', ${actionLog.metadata} -> 'target_url'
          ) || coalesce(${actionLog.metadata}, '{}'::jsonb)
          ELSE ${actionLog.metadata} END`,
      })
      .where(
        and(
          sql`NOT ${tookEffect}`,
          inArray(
            actionLog.id,
            tx
              .select({ id: sql<string>`${intelligenceDecisions.actionLogId}` })
              .from(intelligenceDecisions)
              .where(inArray(intelligenceDecisions.id, decisionIds)),
          ),
        ),
      );
    return windows.length;
  });

  if (closed > 0) {
    logger.warn(
      { closed },
      "Attribution windows closed: action never took effect, returned for approval or release",
    );
  }
}

const MAX_JUDGED_PER_PASS = 100;

/**
 * Measure every experiment whose window has closed.
 *
 * One failure does not abort the pass: an experiment that cannot be measured is
 * marked `error` and left behind honestly, rather than blocking the ones that can.
 */
export async function measureDueExperiments(now: Date = new Date()): Promise<MeasuredExperiment[]> {
  const db = getDb();
  await reopenUnreleasedActions(now);

  const due = await db
    .select()
    .from(schema.intelligenceExperiments)
    .where(
      and(
        eq(schema.intelligenceExperiments.status, "measuring"),
        lte(schema.intelligenceExperiments.measurementEnd, now),
      ),
    )
    // Oldest first, and more than one pass judges: some of these wait for their last days
    // to arrive, and must not keep the ones behind them from being judged.
    .orderBy(asc(schema.intelligenceExperiments.measurementEnd))
    .limit(10 * MAX_JUDGED_PER_PASS);

  const measured: MeasuredExperiment[] = [];

  let judged = 0;
  for (const experiment of due) {
    if (judged >= MAX_JUDGED_PER_PASS) break;
    try {
      const metric = experiment.targetMetric as TargetMetric;
      const rules = METRIC_RULES[metric];
      if (!rules) throw new Error(`Unknown target metric "${experiment.targetMetric}"`);

      const windows = {
        baselineStart: experiment.baselineStart,
        baselineEnd: experiment.baselineEnd,
        measurementStart: experiment.measurementStart,
        measurementEnd: experiment.measurementEnd,
      };
      // Left open: a later pass judges it once the days it is about are in.
      if (
        isGrowthTarget(metric) &&
        !(await growthDataSettled(metric, experiment.clientId, windows, now))
      )
        continue;
      judged++;
      const marketKey =
        metric === "serp_position" ? await marketOfDecision(experiment.decisionId) : null;
      const { clientId, entityId } = experiment;
      const comparison = isVitalTarget(metric)
        ? await compareVitals(
            metric,
            clientId,
            entityId,
            windows,
            releaseOf(experiment.result).release_contract_id ?? null,
          )
        : isGrowthTarget(metric)
          ? await compareGrowth(metric, clientId, entityId, windows)
          : await compareMetric(metric, clientId, entityId, windows, marketKey);

      const verdict = judgeComparison(comparison, rules);
      const learnings = summarizeExperiment({
        hypothesis: experiment.hypothesis,
        targetMetric: metric,
        entityId: experiment.entityId,
        verdict,
        comparison,
      });

      // Only while the window is still open: an operator may have withdrawn the
      // release since it was read, and that closes the window without a verdict.
      const recorded = await db
        .update(schema.intelligenceExperiments)
        .set({
          status: verdict === "inconclusive" ? "inconclusive" : "measured",
          result: { ...releaseOf(experiment.result), verdict, comparison, learnings },
        })
        .where(
          and(
            eq(schema.intelligenceExperiments.id, experiment.id),
            eq(schema.intelligenceExperiments.status, "measuring"),
          ),
        )
        .returning({ id: schema.intelligenceExperiments.id });
      if (recorded.length === 0) continue;

      // Feed the existing outcome row so the existing memory promoter picks it
      // up. Only a decisive verdict is promoted: `success` is a claim, and an
      // inconclusive measurement does not support one.
      if (experiment.actionOutcomeId && verdict !== "inconclusive") {
        await db
          .update(schema.actionOutcomes)
          .set({
            measuredAt: now,
            success: verdict === "improved",
            learnings,
          })
          .where(
            and(
              eq(schema.actionOutcomes.id, experiment.actionOutcomeId),
              isNull(schema.actionOutcomes.measuredAt),
            ),
          );
      }

      // Close the loop on the opportunity itself (contract C3). `improved`
      // resolves it; `declined` and `unchanged` reopen it, because a remedy that
      // did not work leaves the problem in place and the next cycle has to be
      // allowed to see it again. A failure here is logged, not thrown: the
      // measurement is already recorded and losing the transition must not undo
      // it or abort the remaining experiments.
      const transition = await applyVerdictToCovered(experiment, verdict, marketKey).catch(
        (error: unknown) => {
          logger.error(
            {
              experimentId: experiment.id,
              err: error instanceof Error ? error.message : String(error),
            },
            "Opportunity transition failed after a successful measurement",
          );
          return null;
        },
      );

      measured.push({
        experimentId: experiment.id,
        verdict,
        comparison,
        learnings,
        opportunityStatus: transition?.status ?? null,
      });
      logger.info(
        { experimentId: experiment.id, metric, verdict, opportunityStatus: transition?.status },
        "Attribution window measured",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error({ experimentId: experiment.id, err: message }, "Experiment measurement failed");
      await db
        .update(schema.intelligenceExperiments)
        .set({ status: "error", result: { ...releaseOf(experiment.result), error: message } })
        .where(
          and(
            eq(schema.intelligenceExperiments.id, experiment.id),
            sql`${schema.intelligenceExperiments.result} -> 'withdrawn' IS NULL`,
          ),
        )
        .catch(() => undefined);
    }
  }

  return measured;
}
