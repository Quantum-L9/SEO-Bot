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
 *   open      → a live claim. The only state the duplicate check suppresses on.
 *   actioned  → a proposal has been logged for it (auto-executed or awaiting
 *               approval). Not yet known to have worked.
 *   resolved  → a linked experiment measured `improved`. Terminal.
 *   expired   → aged out with no recurrence. Terminal.
 *
 * `actioned` returns to `open` when the experiment REFUTES the remedy
 * (`declined`) or shows no effect (`unchanged`). That reopening is the point:
 * a remedy that did not work leaves the problem in place, and the next cycle
 * must be allowed to see it again and try something else. Only a measured
 * improvement closes an opportunity.
 *
 * The second half of C3 is the approved-action sweep: an operator approves an
 * action and the sweep gives it an outcome row, a measurement window and its
 * follow-up job. WHEN depends on who makes the action take effect
 * (`action-effects.ts`):
 *
 *   - SEO-Bot carries it out itself (mail, submissions): on approval, measured
 *     from the approval.
 *   - it changes the client's site: only once a confirmed release is stamped on
 *     the row (`release-stamp.ts`), measured from that release. Until then the
 *     row stays approved and untouched — an approval is not a site change, and a
 *     window opened on one measures noise.
 *
 * Surpass-plan proposals are site changes that never had a decision row. They
 * are measured the same way, from what their own metadata says they are about.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { and, eq, inArray, isNotNull, isNull, lt, not, or, sql } from "drizzle-orm";
import { getConfig } from "../core/config.js";
import { getDb, schema } from "../core/database/index.js";
import { createModuleLogger } from "../core/logger.js";
import type { Scheduler } from "../core/scheduler.js";
import { isProposalOnly, requiresSiteRelease } from "./action-effects.js";
import { planTemplateFor } from "./action-planner.js";
import { type FollowUpClient, queueFollowUpJob } from "./follow-up.js";
import { resolveCapabilities } from "./mode.js";
import { type ExperimentVerdict, openExperiment, type TargetMetric } from "./outcome-attributor.js";
import {
  proposalOnlySql,
  readReleaseStamp,
  releaseStampedBy,
  requiresSiteReleaseSql,
} from "./release-stamp.js";
import { normalizePageKey, type OpportunityType } from "./types.js";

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

// ─── Approved-action sweep ───────────────────────────────────────────────────

export interface ApprovedActionPickup {
  readonly actionLogId: string;
  readonly clientId: string;
  readonly opportunityId: string | null;
  /** Null for a surpass-plan proposal, which no decision row stands behind. */
  readonly decisionId: string | null;
  readonly actionOutcomeId: string;
  readonly experimentId: string | null;
  readonly followUpJobQueued: boolean;
}

interface ApprovedRow {
  readonly actionLogId: string;
  readonly clientId: string;
  readonly action: string;
  readonly module: string;
  readonly metadata: unknown;
  readonly approvedAt: Date | null;
  readonly decisionId: string | null;
  readonly opportunityId: string | null;
  readonly opportunityType: string | null;
  readonly targetUrl: string | null;
  readonly targetKeyword: string | null;
  readonly evidence: unknown;
}

/**
 * Approved actions that are ready to be measured and have not been picked up.
 *
 * Two kinds of row are this plane's to measure: one a decision points at, and a
 * proposal-only record. A sweep keyed on `status = 'approved'` alone would also
 * claim approvals belonging to other modules and open windows nobody asked for.
 *
 * Readiness is decided here, in SQL, and not after the read: unreleased site
 * changes can wait for weeks, and a page of them would use up the LIMIT and
 * starve every row that is ready.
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
      approvedAt: schema.actionLog.approvedAt,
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
        eq(schema.actionLog.status, "approved"),
        // The claim marker. Set once the sweep has opened the window, so a
        // retried sweep re-reads nothing it already handled.
        isNull(schema.actionLog.executedAt),
        or(isNotNull(schema.intelligenceDecisions.id), proposalOnlySql(schema.actionLog.metadata)),
        or(
          not(requiresSiteReleaseSql(schema.actionLog.action, schema.actionLog.metadata)),
          releaseStampedBy(schema.actionLog.metadata, now),
        ),
      ),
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
 * `at` is when the action took effect, so for a site change the row reads as
 * executed at its release, not at the sweep that noticed it.
 */
async function claimApprovedAction(
  db: Pick<ReturnType<typeof getDb>, "update">,
  actionLogId: string,
  at: Date,
): Promise<boolean> {
  const claimed = await db
    .update(schema.actionLog)
    .set({ executedAt: at, executionResult: "intelligence: measurement window opened" })
    .where(and(eq(schema.actionLog.id, actionLogId), isNull(schema.actionLog.executedAt)))
    .returning({ id: schema.actionLog.id });
  return claimed.length > 0;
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
  if (metric === "page_exit_rate") return row.targetUrl;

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

/**
 * What a proposal-only record can be judged by, read from its own metadata.
 *
 * The keyword comes first because a surpass plan exists to win one: its ranking
 * is the claim under test. The page's exit rate is the fallback for a record
 * that names only a URL. Null when it names neither. The hypothesis names the
 * action and not its description: that text is model-written, and a hypothesis is
 * quoted into governed memory.
 */
export function measurementFromProposal(action: string, metadata: unknown): MeasurementPlan | null {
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

/** The metric, entity and hypothesis for one approved row, or null when it has none. */
function measurementFor(row: ApprovedRow): MeasurementPlan | null {
  if (!row.opportunityType) {
    return isProposalOnly(row.metadata) ? measurementFromProposal(row.action, row.metadata) : null;
  }
  const template = planTemplateFor(row.opportunityType as OpportunityType);
  if (!template) return null;
  const entityId = attributionEntityFromStored(template.targetMetric, row);
  if (!entityId) return null;
  return { targetMetric: template.targetMetric, entityId, hypothesis: template.hypothesis };
}

/**
 * When an approved action took effect, or null when it has not yet.
 *
 * For a site change that is the release instant. For an action SEO-Bot carries
 * out it is the approval, not the sweep: measuring from the sweep would shift
 * every window by however long the approval sat unread.
 */
function effectiveAt(row: ApprovedRow, now: Date): Date | null {
  if (!requiresSiteRelease(row.action, row.metadata)) return row.approvedAt ?? now;
  const release = readReleaseStamp(row.metadata);
  if (!release) return null;
  const releasedAt = new Date(release.releasedAt);
  return releasedAt <= now ? releasedAt : null;
}

async function loadFollowUpClient(clientId: string): Promise<FollowUpClient | undefined> {
  const db = getDb();
  const [client] = await db
    .select({
      id: schema.clients.id,
      domain: schema.clients.domain,
      config: schema.clients.config,
    })
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);
  return client;
}

/** Whether triage already queued this row's follow-up when it logged the proposal. */
function followUpAlreadyQueued(metadata: unknown): boolean {
  return (metadata as { follow_up_queued?: unknown } | null)?.follow_up_queued === true;
}

/**
 * Claim one row and open everything that measures it: the outcome row, then the
 * experiment, so the experiment always references a real outcome. Null when
 * another sweep already claimed it.
 *
 * One transaction, because the claim is what stops the row ever being read again.
 * Committed on its own, a failed insert after it would lose the measurement of a
 * real release for good; rolled back with it, the next sweep tries again. A
 * concurrent sweep waits on the claimed row, then matches nothing.
 */
async function openMeasurement(
  row: ApprovedRow,
  executedAt: Date,
  config: ReturnType<typeof getConfig>,
): Promise<{ actionOutcomeId: string; experimentId: string | null } | null> {
  const measurement = measurementFor(row);

  return getDb().transaction(async (tx) => {
    if (!(await claimApprovedAction(tx, row.actionLogId, executedAt))) return null;

    const [outcome] = await tx
      .insert(schema.actionOutcomes)
      .values({
        clientId: row.clientId,
        module: row.module,
        action: row.action,
        executedAt,
      })
      .returning({ id: schema.actionOutcomes.id });

    if (!measurement) {
      // The outcome row still exists, so the action is recorded; it simply has no
      // metric to be judged against. Saying so is better than opening a window
      // that can only ever return `inconclusive`.
      logger.warn(
        { actionLogId: row.actionLogId, opportunityType: row.opportunityType },
        "Approved action has no attribution entity — recorded without a measurement window",
      );
      return { actionOutcomeId: outcome.id, experimentId: null };
    }

    const experimentId = await openExperiment(
      {
        clientId: row.clientId,
        decisionId: row.decisionId,
        actionOutcomeId: outcome.id,
        hypothesis: measurement.hypothesis,
        targetMetric: measurement.targetMetric,
        entityType: measurement.targetMetric === "serp_position" ? "keyword" : "page",
        entityId: measurement.entityId,
        executedAt,
        baselineDays: config.INTELLIGENCE_BASELINE_DAYS,
        measurementDays: config.INTELLIGENCE_MEASUREMENT_DAYS,
      },
      tx,
    );
    return { actionOutcomeId: outcome.id, experimentId };
  });
}

/**
 * Give every approved action that has taken effect an `action_outcomes` row, an
 * attribution window, and its follow-up job.
 *
 * Ordering matters: the measurement commits first, then the job is queued. A
 * failure on one action is logged and skipped rather than aborting the sweep —
 * the remaining approvals are independent and should not wait on it.
 */
export async function sweepApprovedActions(
  scheduler?: Scheduler,
  now: Date = new Date(),
  limit = 50,
): Promise<ApprovedActionPickup[]> {
  const config = getConfig();
  const capabilities = resolveCapabilities({
    mode: config.INTELLIGENCE_MODE,
    llmPlanningEnabled: config.INTELLIGENCE_LLM_PLANNING_ENABLED,
    allowOutreachRouting: config.INTELLIGENCE_ALLOW_OUTREACH_ROUTING,
    allowSiteMutation: config.INTELLIGENCE_ALLOW_SITE_MUTATION,
  });
  const rows = await loadApprovedActions(limit, now);
  const pickups: ApprovedActionPickup[] = [];

  for (const row of rows) {
    try {
      // The query already excludes these; the typed reader has the last word on
      // what counts as a stamp.
      const executedAt = effectiveAt(row, now);
      if (!executedAt) {
        logger.warn(
          { actionLogId: row.actionLogId },
          "Site change has no valid release stamp — left approved and unmeasured",
        );
        continue;
      }

      const opened = await openMeasurement(row, executedAt, config);
      if (!opened) continue;

      // The rollout gate applies only to the QUEUE — whether this environment may
      // yet reach the outside world on the bot's behalf. The measurement above is
      // unconditional.
      const followUpJob = row.opportunityType
        ? (planTemplateFor(row.opportunityType as OpportunityType)?.followUpJob ?? null)
        : null;
      let followUpJobQueued = false;
      if (followUpJob && scheduler && !followUpAlreadyQueued(row.metadata)) {
        followUpJobQueued = await queueFollowUpJob({
          scheduler,
          job: followUpJob,
          clientId: row.clientId,
          client: await loadFollowUpClient(row.clientId),
          capabilities,
          // The outcome row, which the conditional claim above created exactly
          // once for this approval. A retried sweep re-queues nothing.
          dedupeKey: opened.actionOutcomeId,
        });
      }

      if (row.opportunityId) await markOpportunityActioned(row.opportunityId);

      pickups.push({
        actionLogId: row.actionLogId,
        clientId: row.clientId,
        opportunityId: row.opportunityId,
        decisionId: row.decisionId,
        actionOutcomeId: opened.actionOutcomeId,
        experimentId: opened.experimentId,
        followUpJobQueued,
      });

      logger.info(
        { actionLogId: row.actionLogId, clientId: row.clientId, experimentId: opened.experimentId },
        "Approved action picked up for measurement",
      );
    } catch (error) {
      logger.error(
        {
          actionLogId: row.actionLogId,
          err: error instanceof Error ? error.message : String(error),
        },
        "Approved-action pickup failed",
      );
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
