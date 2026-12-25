/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Opportunity Lifecycle (ADR-0016, contract C3)
 *
 * An opportunity is a claim that something is wrong. Until this module existed
 * that claim had no ending: `status` defaulted to `open` and nothing ever moved
 * it, so the table was a growing pile of assertions with no way to tell a
 * problem that was fixed from one that is still live.
 *
 * That is not a cosmetic gap. `runner.ts` suppresses an opportunity whose
 * fingerprint is already open, and with no transition an unbounded
 * `status = 'open'` lookup matches every opportunity ever recorded — so a
 * problem acted on once and NOT actually fixed would be re-detected, re-grouped
 * to the same fingerprint, and silently discarded on every later run. The bot
 * would go quiet on exactly the problems its first remedy failed to solve. The
 * cooldown bound on that lookup was a holding measure; the transitions below are
 * the real fix.
 *
 * The states, and what moves between them:
 *
 *   open      → a live claim with no remedy under way. Never suppressed.
 *   actioned  → a proposal has been logged for it (auto-executed or awaiting
 *               approval). Not yet known to have worked. The only state
 *               the duplicate check suppresses on.
 *   resolved  → a linked experiment measured `improved`. Terminal.
 *   expired   → aged out with no recurrence. Terminal.
 *
 * `actioned` returns to `open` when the experiment REFUTES the remedy
 * (`declined`) or shows no effect (`unchanged`). That reopening is the point:
 * a remedy that did not work leaves the problem in place, and the next cycle
 * must be allowed to see it again and try something else. Only a measured
 * improvement closes an opportunity.
 *
 * The second half of C3 is what follows an operator's approval, and it has two
 * separate moments:
 *
 *   - ON APPROVAL, the action's follow-up job is queued. It is the bot's own
 *     analysis and it prepares the change, so waiting for the change would be
 *     backwards (`queueApprovedFollowUps`).
 *   - ON RELEASE, the action is recorded as executed and measured. Only a
 *     confirmed release stamped on the row counts (`release-stamp.ts`), and every
 *     date is the release's. Until then the row stays approved and untouched — an
 *     approval is not a site change, and a window opened on one measures noise
 *     (`sweepApprovedActions`).
 *
 * An action that no site release can ship is never recorded as executed: nothing
 * in SEO-Bot performs one (`action-effects.ts`).
 *
 * One release makes one experiment per metric and entity, however many proposals
 * it ships. Two proposals for one keyword would otherwise read the same rankings
 * twice and look like two results that agree.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { type AnyColumn, and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { getConfig } from "../core/config.js";
import { getDb, schema } from "../core/database/index.js";
import { createModuleLogger } from "../core/logger.js";
import type { Scheduler } from "../core/scheduler.js";
import { isProposalOnly, requiresSiteRelease } from "./action-effects.js";
import { PLAN_TEMPLATES, planTemplateFor } from "./action-planner.js";
import { requestFollowUp } from "./follow-up.js";
import { isGrowthTarget } from "./growth-comparison.js";
import { followUpJobBlockedReason, resolveCapabilities } from "./mode.js";
import { type ExperimentVerdict, openExperiment, type TargetMetric } from "./outcome-attributor.js";
import { releaseCandidateSql } from "./release-candidates.js";
import {
  confirmedRelease,
  mergeMetadataSql,
  pageAbsentFromRelease,
  type ReleaseStamp,
  releaseConfirmedSql,
} from "./release-stamp.js";
import { normalizePageKey, type OpportunityType } from "./types.js";
import { isVitalTarget, vitalMetricOf } from "./vitals-comparison.js";

const logger = createModuleLogger("intelligence:lifecycle");

/** Closed set. A status outside this set means someone wrote a typo, not a state. */
export const OPPORTUNITY_STATUSES = ["open", "actioned", "resolved", "expired"] as const;
export type OpportunityStatus = (typeof OPPORTUNITY_STATUSES)[number];

/** Statuses the duplicate-suppression lookup treats as live work. */
export const ACTIVE_OPPORTUNITY_STATUSES: readonly OpportunityStatus[] = ["open", "actioned"];

/** Terminal statuses. Nothing transitions out of these. */
export const TERMINAL_OPPORTUNITY_STATUSES: readonly OpportunityStatus[] = ["resolved", "expired"];

/**
 * Where a measured verdict leaves the opportunity it was measuring.
 *
 * Pure, so the rule that decides "did this actually close?" is testable without
 * a database — and separable from the SQL that applies it.
 */
export function statusForVerdict(verdict: ExperimentVerdict): OpportunityStatus | null {
  switch (verdict) {
    case "improved":
      // The remedy worked. This is the only verdict that closes an opportunity.
      return "resolved";
    case "declined":
    case "unchanged":
      // The remedy did not work, so the problem is still there. Reopening is
      // what lets the next cycle see it and try a different remedy, instead of
      // suppressing it forever behind an `actioned` row nobody will revisit.
      return "open";
    default:
      // Too little data to judge. Leave the opportunity where it is rather than
      // inventing a transition out of an absence of evidence.
      return null;
  }
}

// ─── Transitions ─────────────────────────────────────────────────────────────

/**
 * Move an opportunity to `actioned` once a proposal has been logged for it.
 *
 * Guarded on `status = 'open'` so a re-run cannot walk a resolved or expired
 * opportunity backwards — BullMQ is at-least-once, and a transition that is not
 * idempotent is a transition that eventually corrupts its own history.
 */
export async function markOpportunityActioned(opportunityId: string): Promise<boolean> {
  const db = getDb();
  const updated = await db
    .update(schema.intelligenceOpportunities)
    .set({ status: "actioned", updatedAt: new Date() })
    .where(
      and(
        eq(schema.intelligenceOpportunities.id, opportunityId),
        eq(schema.intelligenceOpportunities.status, "open"),
      ),
    )
    .returning({ id: schema.intelligenceOpportunities.id });
  return updated.length > 0;
}

/**
 * Apply a measured verdict to the opportunity the experiment was measuring.
 *
 * The link is experiment → decision → opportunity. An experiment with no
 * decision, or a decision with no opportunity, simply has nothing to transition:
 * that is the orphaned-FK case, and it returns `null` rather than throwing, so
 * one broken link cannot abort a whole attribution pass.
 */
export async function applyVerdictToOpportunity(
  decisionId: string | null,
  verdict: ExperimentVerdict,
): Promise<{ opportunityId: string; status: OpportunityStatus } | null> {
  if (!decisionId) return null;

  const nextStatus = statusForVerdict(verdict);
  if (!nextStatus) return null;

  const db = getDb();
  const [decision] = await db
    .select({ opportunityId: schema.intelligenceDecisions.opportunityId })
    .from(schema.intelligenceDecisions)
    .where(eq(schema.intelligenceDecisions.id, decisionId))
    .limit(1);

  const opportunityId = decision?.opportunityId;
  if (!opportunityId) return null;

  // Only an `actioned` opportunity is awaiting a verdict. Guarding on it keeps
  // a late or duplicate measurement from reopening something already resolved.
  const updated = await db
    .update(schema.intelligenceOpportunities)
    .set({ status: nextStatus, updatedAt: new Date() })
    .where(
      and(
        eq(schema.intelligenceOpportunities.id, opportunityId),
        eq(schema.intelligenceOpportunities.status, "actioned"),
      ),
    )
    .returning({ id: schema.intelligenceOpportunities.id });

  if (updated.length === 0) return null;

  logger.info({ opportunityId, verdict, status: nextStatus }, "Opportunity status updated");
  return { opportunityId, status: nextStatus };
}

/**
 * Expire opportunities that aged out without recurring.
 *
 * "Recurrence" is a newer row carrying the same (client_id, fingerprint): every
 * run re-derives opportunities from the signals it extracted, so a problem that
 * is still real produces the same fingerprint again. No newer row means the
 * extractors stopped seeing it — the claim went stale on its own, which is a
 * different thing from having been fixed, and `expired` says so honestly rather
 * than crediting the bot with a `resolved`.
 *
 * The age threshold must exceed `INTELLIGENCE_SIGNAL_COOLDOWN_DAYS`: within the
 * cooldown, a signal is suppressed and no new opportunity row is written, so an
 * expiry window shorter than the cooldown would read normal suppression as
 * absence and expire live problems. `assertLifecycleConfig` proves that.
 */
export async function expireStaleOpportunities(
  now: Date = new Date(),
  expiryDays: number = getConfig().INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS,
): Promise<number> {
  const db = getDb();
  const cutoff = new Date(now.getTime() - expiryDays * 86_400_000);

  // Self-referencing NOT EXISTS: inside an UPDATE the target table is addressed
  // unaliased, so the correlated columns below resolve to the row being tested.
  const expired = await db
    .update(schema.intelligenceOpportunities)
    .set({ status: "expired", updatedAt: now })
    .where(
      and(
        inArray(schema.intelligenceOpportunities.status, [...ACTIVE_OPPORTUNITY_STATUSES]),
        lt(schema.intelligenceOpportunities.updatedAt, cutoff),
        sql`NOT EXISTS (
          SELECT 1
          FROM ${schema.intelligenceOpportunities} newer
          WHERE newer.client_id = ${schema.intelligenceOpportunities.clientId}
            AND newer.fingerprint = ${schema.intelligenceOpportunities.fingerprint}
            AND newer.created_at > ${cutoff}
        )`,
      ),
    )
    .returning({ id: schema.intelligenceOpportunities.id });

  if (expired.length > 0) {
    logger.info({ expired: expired.length, expiryDays }, "Stale opportunities expired");
  }
  return expired.length;
}

// ─── Fair retries ────────────────────────────────────────────────────────────

/** `metadata` keys a sweep writes on a row it could not finish. */
type DeferralKey = "follow_up_deferred_at" | "measurement_deferred_at";

/**
 * Least recently deferred first, never-deferred before all.
 *
 * A row that fails every time is retried on every sweep. Read in a fixed order,
 * enough of them would fill the LIMIT and nothing behind them would ever run; at
 * the back of the line they only use slots no other row wants. ISO timestamps in
 * UTC sort as text.
 */
function leastRecentlyDeferred(metadata: AnyColumn, key: DeferralKey) {
  return sql`${metadata} ->> ${key} ASC NULLS FIRST`;
}

/** Send a row to the back of the line. Never throws: the failure is already logged. */
async function defer(actionLogId: string, key: DeferralKey): Promise<void> {
  try {
    await getDb()
      .update(schema.actionLog)
      .set({
        metadata: mergeMetadataSql(schema.actionLog.metadata, {
          [key]: new Date().toISOString(),
        }),
      })
      .where(eq(schema.actionLog.id, actionLogId));
  } catch (error) {
    logger.error({ actionLogId, err: errorMessage(error) }, "Could not defer a failed action");
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ─── On approval: the follow-up job ──────────────────────────────────────────

/**
 * Get every approved action its follow-up job, and return how many were queued.
 *
 * One run serves every action of a client that needs the same job, so this is
 * usually fewer than the actions dealt with (`follow-up.ts`). Triage asks itself
 * when policy and rollout allow; this covers the rest: a proposal withheld in
 * `recommend`, or one the policy holds for a person. A job the rollout gate blocks
 * is not asked for at all, so the row waits — and is picked up if the operator
 * raises the mode — without using up the LIMIT.
 */
export async function queueApprovedFollowUps(
  scheduler: Scheduler | undefined,
  limit = 50,
  now: Date = new Date(),
): Promise<number> {
  if (!scheduler) return 0;
  const config = getConfig();
  const capabilities = resolveCapabilities({
    mode: config.INTELLIGENCE_MODE,
    llmPlanningEnabled: config.INTELLIGENCE_LLM_PLANNING_ENABLED,
    allowOutreachRouting: config.INTELLIGENCE_ALLOW_OUTREACH_ROUTING,
    allowSiteMutation: config.INTELLIGENCE_ALLOW_SITE_MUTATION,
  });
  const routable = Object.entries(PLAN_TEMPLATES).flatMap(([type, template]) =>
    template?.followUpJob && !followUpJobBlockedReason(template.followUpJob, capabilities)
      ? [type]
      : [],
  );
  if (routable.length === 0) return 0;

  const { actionLog, clients, intelligenceDecisions, intelligenceOpportunities } = schema;
  const rows = await getDb()
    .select({
      actionLogId: actionLog.id,
      clientId: actionLog.clientId,
      opportunityType: intelligenceOpportunities.opportunityType,
      clientDomain: clients.domain,
      clientConfig: clients.config,
    })
    .from(actionLog)
    .innerJoin(intelligenceDecisions, eq(intelligenceDecisions.actionLogId, actionLog.id))
    .innerJoin(
      intelligenceOpportunities,
      eq(intelligenceOpportunities.id, intelligenceDecisions.opportunityId),
    )
    .leftJoin(clients, eq(clients.id, actionLog.clientId))
    .where(
      and(
        eq(actionLog.status, "approved"),
        isNull(actionLog.executedAt),
        inArray(intelligenceOpportunities.opportunityType, routable),
        sql`${actionLog.metadata} -> 'follow_up' IS NULL`,
      ),
    )
    .orderBy(
      leastRecentlyDeferred(actionLog.metadata, "follow_up_deferred_at"),
      asc(actionLog.createdAt),
    )
    .limit(limit);

  let queued = 0;
  for (const row of rows) {
    const job = planTemplateFor(row.opportunityType as OpportunityType)?.followUpJob;
    if (!job) continue;
    try {
      const handled = await requestFollowUp({
        scheduler,
        job,
        actionLogId: row.actionLogId,
        clientId: row.clientId,
        client: { id: row.clientId, domain: row.clientDomain ?? "", config: row.clientConfig },
        capabilities,
        now,
      });
      if (handled === "queued") queued += 1;
      if (handled === null) await defer(row.actionLogId, "follow_up_deferred_at");
    } catch (error) {
      logger.error(
        { actionLogId: row.actionLogId, job, err: errorMessage(error) },
        "Follow-up job of an approved action could not be queued",
      );
      await defer(row.actionLogId, "follow_up_deferred_at");
    }
  }
  return queued;
}

// ─── On release: the record and the measurement ──────────────────────────────

export interface ApprovedActionPickup {
  readonly actionLogId: string;
  readonly clientId: string;
  readonly opportunityId: string | null;
  /** Null for a surpass-plan proposal, which no decision row stands behind. */
  readonly decisionId: string | null;
  readonly actionOutcomeId: string;
  /** Shared by every proposal of one release that aims at the same entity. */
  readonly experimentId: string | null;
}

interface ApprovedRow {
  readonly actionLogId: string;
  readonly clientId: string;
  readonly action: string;
  readonly module: string;
  readonly metadata: unknown;
  readonly createdAt: Date;
  readonly decisionId: string | null;
  readonly opportunityId: string | null;
  readonly opportunityType: string | null;
  readonly targetUrl: string | null;
  readonly targetKeyword: string | null;
  readonly evidence: unknown;
}

/**
 * Approved site changes whose release is confirmed and not yet picked up.
 *
 * Which rows qualify is `releaseCandidateSql`, the rule the machine route lists by:
 * a proposal Website-Bot could import is one this sweep will measure.
 *
 * Readiness is decided here, in SQL, and not after the read: unreleased changes
 * can wait for weeks, and a page of them would use up the LIMIT and starve every
 * row that is ready.
 */
async function loadApprovedActions(limit: number, now: Date): Promise<ApprovedRow[]> {
  const db = getDb();
  return db
    .select({
      actionLogId: schema.actionLog.id,
      clientId: schema.actionLog.clientId,
      action: schema.actionLog.action,
      module: schema.actionLog.module,
      metadata: schema.actionLog.metadata,
      createdAt: schema.actionLog.createdAt,
      decisionId: schema.intelligenceDecisions.id,
      opportunityId: schema.intelligenceDecisions.opportunityId,
      opportunityType: schema.intelligenceOpportunities.opportunityType,
      targetUrl: schema.intelligenceOpportunities.targetUrl,
      targetKeyword: schema.intelligenceOpportunities.targetKeyword,
      evidence: schema.intelligenceOpportunities.evidence,
    })
    .from(schema.actionLog)
    .leftJoin(
      schema.intelligenceDecisions,
      eq(schema.intelligenceDecisions.actionLogId, schema.actionLog.id),
    )
    .leftJoin(
      schema.intelligenceOpportunities,
      eq(schema.intelligenceOpportunities.id, schema.intelligenceDecisions.opportunityId),
    )
    .where(
      and(
        // `executed_at` in this rule is the claim marker: set once the sweep has
        // recorded the release, so a retried sweep re-reads nothing it handled.
        releaseCandidateSql(),
        releaseConfirmedSql(schema.actionLog, now),
      ),
    )
    .orderBy(
      leastRecentlyDeferred(schema.actionLog.metadata, "measurement_deferred_at"),
      asc(schema.actionLog.createdAt),
    )
    .limit(limit);
}

/**
 * Claim one approved action by stamping `executed_at`, conditional on it still
 * being unstamped.
 *
 * Claim-then-act, not act-then-mark: two concurrent sweeps (or one retried by
 * BullMQ) would otherwise both pass the `IS NULL` read and each open a
 * measurement window, double-counting the same change. Only the update that
 * actually returns a row proceeds.
 *
 * The row must still carry the release that was read: an operator may withdraw it
 * between the read and the claim. It reads as executed at that release, not at the
 * sweep that noticed it.
 */
async function claimApprovedAction(
  db: Pick<ReturnType<typeof getDb>, "update">,
  actionLogId: string,
  release: ReleaseStamp,
): Promise<boolean> {
  const claimed = await db
    .update(schema.actionLog)
    .set({
      executedAt: new Date(release.releasedAt),
      executionResult: `released by Website-Bot in ${release.contractId}`,
    })
    .where(
      and(
        eq(schema.actionLog.id, actionLogId),
        isNull(schema.actionLog.executedAt),
        eq(schema.actionLog.status, "approved"),
        sql`${schema.actionLog.metadata} #>> '{release,contractId}' = ${release.contractId}`,
        sql`${schema.actionLog.metadata} #>> '{release,releasedAt}' = ${release.releasedAt}`,
      ),
    )
    .returning({ id: schema.actionLog.id });
  return claimed.length > 0;
}

/** Whether a metric is of one page, and its entity a path. */
function isPageMetric(metric: TargetMetric): boolean {
  return (
    metric === "page_exit_rate" ||
    isVitalTarget(metric) ||
    (isGrowthTarget(metric) && metric !== "verified_backlinks")
  );
}

/**
 * Which entity a metric is measured against, reconstructed from the STORED
 * opportunity row rather than an in-memory `ScoredOpportunity`.
 *
 * The sweep runs long after the run that produced the opportunity, so the
 * signals are only available as the `evidence` JSON the scorer wrote. Citation
 * rate is measured per platform, and the platform lives on a signal — hence the
 * walk into `evidence.signals`.
 */
export function attributionEntityFromStored(
  metric: TargetMetric,
  row: { targetKeyword: string | null; targetUrl: string | null; evidence: unknown },
): string | null {
  if (metric === "serp_position") return row.targetKeyword;
  // Page rates are stored by path; an opportunity may have recorded a full URL.
  if (isPageMetric(metric)) return normalizePageKey(row.targetUrl);
  // Of all the client's prospects: a link belongs to no page the release names.
  if (metric === "verified_backlinks") return "link_prospects";

  const signals = (row.evidence as { signals?: unknown })?.signals;
  if (!Array.isArray(signals)) return null;
  for (const signal of signals) {
    const platform = (signal as { evidence?: { platform?: unknown } })?.evidence?.platform;
    if (typeof platform === "string" && platform.trim() !== "") return platform;
  }
  return null;
}

interface MeasurementPlan {
  readonly targetMetric: TargetMetric;
  readonly entityId: string;
  readonly hypothesis: string;
}

/** The answer engine a record asks to be judged on (`metadata.measurement`), or null. */
function citationPlatformOf(metadata: unknown): string | null {
  const { measurement } = (metadata ?? {}) as { measurement?: unknown };
  const { metric, platform } = (measurement ?? {}) as { metric?: unknown; platform?: unknown };
  return metric === "aeo_citation_rate" && typeof platform === "string" && platform.trim() !== ""
    ? platform
    : null;
}

/**
 * What a proposal-only record can be judged by, read from its own metadata.
 *
 * A record written because an answer engine did not cite the site says so, and is
 * judged by that engine's citation rate. The rate covers all of the client's
 * questions, not one page: two pages released together share one verdict.
 *
 * Otherwise the keyword comes first because a surpass plan exists to win one: its ranking
 * is the claim under test. The page's exit rate is the fallback for a record
 * that names only a URL. Null when it names neither. The hypothesis names the
 * action and not its description: that text is model-written, and a hypothesis is
 * quoted into governed memory.
 */
export function measurementFromProposal(action: string, metadata: unknown): MeasurementPlan | null {
  const platform = citationPlatformOf(metadata);
  if (platform) {
    return {
      targetMetric: "aeo_citation_rate",
      entityId: platform,
      hypothesis: `Site change ${action} raises how often this answer engine cites the client.`,
    };
  }
  const { keyword, clientUrl } = (metadata ?? {}) as { keyword?: unknown; clientUrl?: unknown };
  if (typeof keyword === "string" && keyword.trim() !== "") {
    return {
      targetMetric: "serp_position",
      entityId: keyword,
      hypothesis: `Site change ${action} improves the position for this keyword.`,
    };
  }
  const page = typeof clientUrl === "string" ? normalizePageKey(clientUrl) : null;
  if (page) {
    return {
      targetMetric: "page_exit_rate",
      entityId: page,
      hypothesis: `Site change ${action} lowers the exit rate on this page.`,
    };
  }
  return null;
}

/**
 * The metric, entity and hypothesis for one approved row, or null when it has none.
 * A page the release does not have has no visitors, so no page metric can judge it.
 */
function measurementFor(row: ApprovedRow): MeasurementPlan | null {
  const plan = declaredMeasurement(row);
  if (!plan) return null;
  return isPageMetric(plan.targetMetric) && pageAbsentFromRelease(row.metadata) ? null : plan;
}

function declaredMeasurement(row: ApprovedRow): MeasurementPlan | null {
  if (!row.opportunityType) {
    return isProposalOnly(row.metadata) ? measurementFromProposal(row.action, row.metadata) : null;
  }
  const template = planTemplateFor(row.opportunityType as OpportunityType);
  if (!template) return null;
  // A speed fix is judged by the metric it was proposed for.
  const targetMetric = isVitalTarget(template.targetMetric)
    ? (vitalMetricOf(row.evidence) ?? template.targetMetric)
    : template.targetMetric;
  const entityId = attributionEntityFromStored(targetMetric, row);
  if (!entityId) return null;
  return { targetMetric, entityId, hypothesis: template.hypothesis };
}

function entityTypeOf(metric: TargetMetric): "keyword" | "client" | "page" {
  if (metric === "serp_position") return "keyword";
  return metric === "verified_backlinks" ? "client" : "page";
}

interface OpenedMeasurement {
  readonly actionOutcomeId: string;
  readonly experimentId: string | null;
  /** The verdict of a shared experiment that was already measured. */
  readonly verdict: ExperimentVerdict | null;
}

/**
 * The experiment that already measures this entity across this release, if any.
 *
 * Takes a transaction-scoped lock on the entity first: two sweeps holding two
 * different rows of one release would otherwise both find nothing and both open a
 * window. The second waits, then sees what the first committed.
 *
 * The same release is the same contract, or another contract at the same instant:
 * either way the windows, and so the numbers, are identical. A window closed because
 * its release was withdrawn measures nothing, so nothing joins it.
 */
async function findSharedExperiment(
  tx: Pick<ReturnType<typeof getDb>, "execute" | "select">,
  clientId: string,
  plan: MeasurementPlan,
  release: ReleaseStamp,
): Promise<{ id: string; verdict: ExperimentVerdict | null } | null> {
  const experiments = schema.intelligenceExperiments;
  const entity = JSON.stringify(["experiment", clientId, plan.targetMetric, plan.entityId]);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${entity}, 0))`);

  const [existing] = await tx
    .select({ id: experiments.id, result: experiments.result })
    .from(experiments)
    .where(
      and(
        eq(experiments.clientId, clientId),
        eq(experiments.targetMetric, plan.targetMetric),
        eq(experiments.entityId, plan.entityId),
        sql`${experiments.result} -> 'withdrawn' IS NULL`,
        or(
          eq(experiments.baselineEnd, new Date(release.releasedAt)),
          sql`${experiments.result} ->> 'release_contract_id' = ${release.contractId}`,
        ),
      ),
    )
    .limit(1);
  if (!existing) return null;
  const verdict = (existing.result as { verdict?: ExperimentVerdict } | null)?.verdict ?? null;
  return { id: existing.id, verdict };
}

/**
 * Claim one row and record its release: an outcome row of its own, and the
 * experiment that measures its entity — opened here, or shared with a proposal of
 * the same release. Null when another sweep already claimed the row.
 *
 * An experiment feeds only the outcome row it was opened for, so a shared one
 * yields one measured outcome, and the memory promoter sees one result.
 *
 * One transaction, because the claim is what stops the row ever being read again.
 * Committed on its own, a failed insert after it would lose the measurement of a
 * real release for good; rolled back with it, a later sweep tries again. A
 * concurrent sweep waits on the claimed row, then matches nothing.
 */
async function openMeasurement(
  row: ApprovedRow,
  release: ReleaseStamp,
  config: ReturnType<typeof getConfig>,
): Promise<OpenedMeasurement | null> {
  const executedAt = new Date(release.releasedAt);
  const plan = measurementFor(row);

  return getDb().transaction(async (tx) => {
    if (!(await claimApprovedAction(tx, row.actionLogId, release))) return null;

    const [outcome] = await tx
      .insert(schema.actionOutcomes)
      .values({
        clientId: row.clientId,
        module: row.module,
        action: row.action,
        executedAt,
      })
      .returning({ id: schema.actionOutcomes.id });

    if (!plan) {
      // The outcome row still exists, so the release is recorded; it simply has no
      // metric to be judged against. Saying so is better than opening a window
      // that can only ever return `inconclusive`.
      logger.warn(
        { actionLogId: row.actionLogId, opportunityType: row.opportunityType },
        "Released action has nothing to measure — recorded without a measurement window",
      );
      return { actionOutcomeId: outcome.id, experimentId: null, verdict: null };
    }

    const shared = await findSharedExperiment(tx, row.clientId, plan, release);
    const experimentId =
      shared?.id ??
      (await openExperiment(
        {
          clientId: row.clientId,
          decisionId: row.decisionId,
          actionOutcomeId: outcome.id,
          hypothesis: plan.hypothesis,
          targetMetric: plan.targetMetric,
          entityType: entityTypeOf(plan.targetMetric),
          entityId: plan.entityId,
          executedAt,
          releaseContractId: release.contractId,
          baselineDays: config.INTELLIGENCE_BASELINE_DAYS,
          measurementDays: config.INTELLIGENCE_MEASUREMENT_DAYS,
        },
        tx,
      ));

    // How the verdict finds the opportunity of every proposal it covers.
    await tx
      .update(schema.actionLog)
      .set({
        metadata: mergeMetadataSql(schema.actionLog.metadata, { experiment_id: experimentId }),
      })
      .where(eq(schema.actionLog.id, row.actionLogId));

    return { actionOutcomeId: outcome.id, experimentId, verdict: shared?.verdict ?? null };
  });
}

/**
 * Record every approved site change whose release is confirmed, and measure it
 * from that release.
 *
 * A failure on one action is logged, deferred and skipped rather than aborting the
 * sweep — the rest are independent and should not wait on it.
 */
export async function sweepApprovedActions(
  now: Date = new Date(),
  limit = 50,
): Promise<ApprovedActionPickup[]> {
  const config = getConfig();
  const rows = await loadApprovedActions(limit, now);
  const pickups: ApprovedActionPickup[] = [];

  for (const row of rows) {
    try {
      // The query already excludes these; the typed reader has the last word on
      // what counts as a release.
      const release = requiresSiteRelease(row.action, row.metadata)
        ? confirmedRelease(row, now)
        : null;
      if (!release) {
        logger.warn(
          { actionLogId: row.actionLogId },
          "Approved action has no confirmed release — left approved and unmeasured",
        );
        continue;
      }

      const opened = await openMeasurement(row, release, config);
      if (!opened) continue;

      if (row.opportunityId) await markOpportunityActioned(row.opportunityId);
      // A row stamped after its release was already measured missed the verdict.
      if (opened.verdict) await applyVerdictToOpportunity(row.decisionId, opened.verdict);

      pickups.push({
        actionLogId: row.actionLogId,
        clientId: row.clientId,
        opportunityId: row.opportunityId,
        decisionId: row.decisionId,
        actionOutcomeId: opened.actionOutcomeId,
        experimentId: opened.experimentId,
      });

      logger.info(
        {
          actionLogId: row.actionLogId,
          clientId: row.clientId,
          release: release.contractId,
          experimentId: opened.experimentId,
        },
        "Released action recorded",
      );
    } catch (error) {
      logger.error(
        { actionLogId: row.actionLogId, err: errorMessage(error) },
        "Released-action pickup failed",
      );
      await defer(row.actionLogId, "measurement_deferred_at");
    }
  }

  return pickups;
}

// ─── Config invariant ────────────────────────────────────────────────────────

/**
 * Expiry must outlast the signal cooldown.
 *
 * Inside the cooldown a repeat observation is suppressed and writes no new
 * opportunity row, so an expiry window shorter than the cooldown would read
 * ordinary suppression as "the problem went away" and expire live work. Checked
 * at registration rather than left as a comment, because the two values are set
 * independently by environment and nothing else would notice them crossing.
 */
export function assertLifecycleConfig(config: {
  INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS: number;
  INTELLIGENCE_SIGNAL_COOLDOWN_DAYS: number;
}): void {
  if (config.INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS <= config.INTELLIGENCE_SIGNAL_COOLDOWN_DAYS) {
    throw new Error(
      `INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS (${config.INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS}) must ` +
        `exceed INTELLIGENCE_SIGNAL_COOLDOWN_DAYS (${config.INTELLIGENCE_SIGNAL_COOLDOWN_DAYS}); ` +
        "otherwise ordinary signal suppression is mistaken for the problem going away and live " +
        "opportunities expire.",
    );
  }
}
