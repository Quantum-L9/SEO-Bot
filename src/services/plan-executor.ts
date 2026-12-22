/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot — Surpass Plan Proposal Recorder (GAP-07)
 *
 * generateSurpassPlan writes status='planned' gap analyses. This service reads
 * them and records each autonomous surpass action as an improvement PROPOSAL
 * through the execution policy (createProposal → logAction). It stops there.
 *
 * It never applies a change. SEO-Bot does not mutate customer website source,
 * repositories or deployments (AGENTS §9): there is no site write, no deploy
 * hook and no build dispatch behind this job. Every proposal is logged as
 * awaiting the operator, and applying it is owned by Website-Bot.
 *
 * Registered as BullMQ job: 'serp:execute-surpass-plans'
 * Runs after: serp:generate-surpass-plan
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { Job } from "bullmq";
import { and, desc, eq } from "drizzle-orm";
import { getDb, schema } from "../core/database/index.js";
import { createProposal, type ExecutionDecision, logAction } from "../core/execution-policy.js";
import { createModuleLogger } from "../core/logger.js";
import type { Scheduler } from "../core/scheduler.js";
import type { SurpassAction } from "../types/index.js";
import { type SiteDeploymentConfig, siteConfigFromClient } from "./site-deployment.js";

const logger = createModuleLogger("plan-executor");

/**
 * The decision every surpass proposal is logged under. It is fixed, not the
 * result of `evaluateExecution`: that policy answers "may this run without
 * approval", and nothing here can run at all. Logging `execute: false` stores
 * the record as `pending_approval`, so it reaches the operator's queue and is
 * never reported as `auto_executed`.
 */
const PROPOSAL_ONLY_DECISION: ExecutionDecision = {
  execute: false,
  reason:
    "Proposal only: SEO-Bot records site improvements and never applies them. " +
    "Site source and deployments are owned by Website-Bot.",
  requiresApproval: true,
};

/** Action types whose proposed value is quoted in the plan's action text. */
const VALUE_BEARING_ACTIONS = new Set([
  "meta_title_update",
  "meta_description_update",
  "heading_optimization",
]);

/**
 * Drop every trailing "/" in one backward pass.
 *
 * `replace(/\/+$/, "")` looks equivalent and is not: an end-anchored quantifier
 * is retried from every start position, so a path with a long run of slashes
 * costs O(n²) (typescript:S8786).
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

/**
 * Convert a live URL to the relative source path a proposal refers to.
 * e.g. https://example.com/services/ → src/pages/services/index.astro
 */
function urlToFilePath(url: string): string | null {
  try {
    const { pathname } = new URL(url);
    const clean = stripTrailingSlashes(pathname);
    return clean === "" ? "src/pages/index.astro" : `src/pages${clean}/index.astro`;
  } catch {
    return null;
  }
}

/**
 * Extract a quoted or colon-separated value from an action description string.
 * e.g. 'Update title: "Best Roofer Austin TX"' → 'Best Roofer Austin TX'
 */
function extractValue(actionText: string): string | null {
  const quoted = /["\u201C\u201D]([^"\u201C\u201D]+)["\u201C\u201D]/.exec(actionText);
  if (quoted) return quoted[1];
  const colon = actionText.indexOf(":");
  if (colon !== -1 && colon + 1 < actionText.length) return actionText.slice(colon + 1).trim();
  return null;
}

type GapAnalysisRow = typeof schema.gapAnalyses.$inferSelect;

/**
 * Record a single autonomous surpass action as a proposal. Returns whether the
 * record was persisted. Nothing is dispatched: the page path and proposed value
 * are carried in the record's metadata for whoever applies it.
 */
async function recordSurpassProposal(
  action: SurpassAction,
  gap: GapAnalysisRow,
  clientId: string,
  siteTarget: SiteDeploymentConfig,
): Promise<"recorded" | "failed"> {
  const actionType = inferActionType(action.action);
  const proposal = createProposal({
    clientId,
    module: "serp-intelligence",
    action: actionType,
    description: action.action,
    rationale: `Surpass plan for keyword: ${gap.keyword}. Impact: ${action.impact}, Effort: ${action.effort}`,
    triggeredBy: `gap-analysis:${gap.keyword}`,
    estimatedImpact: action.impact,
    metadata: {
      proposalOnly: true,
      keyword: gap.keyword,
      clientUrl: gap.clientUrl ?? null,
      targetRepo: siteTarget.websiteBotRepo || null,
      sourceBranch: siteTarget.sourceBranch,
      targetPath: gap.clientUrl ? urlToFilePath(gap.clientUrl) : null,
      proposedValue: VALUE_BEARING_ACTIONS.has(actionType) ? extractValue(action.action) : null,
    },
  });

  try {
    await logAction(proposal, PROPOSAL_ONLY_DECISION);
    logger.info({ actionType, keyword: gap.keyword }, "Surpass proposal recorded (not applied)");
    return "recorded";
  } catch (err: unknown) {
    logger.error(
      { actionType, keyword: gap.keyword, error: err instanceof Error ? err.message : String(err) },
      "Recording the surpass proposal failed",
    );
    return "failed";
  }
}

/**
 * BullMQ job handler. Reads the client's status='planned' gap analyses, records
 * each autonomous action as a proposal, and marks the gap 'proposed'. It makes
 * no outbound request and applies nothing.
 */
export async function executeSurpassPlans(job: Job): Promise<void> {
  const { clientId, clientDomain } = job.data;
  if (!clientId) return;

  // Names the site the proposals are about (non-secret, `dryRun` always true).
  // The scheduler fan-out attaches `clients.config` as `job.data.clientConfig`;
  // never assume it is present.
  const siteTarget = siteConfigFromClient(job.data.clientConfig);

  const db = getDb();

  const plannedGaps = await db
    .select()
    .from(schema.gapAnalyses)
    .where(and(eq(schema.gapAnalyses.clientId, clientId), eq(schema.gapAnalyses.status, "planned")))
    .orderBy(desc(schema.gapAnalyses.generatedAt))
    .limit(5);

  if (!plannedGaps.length) {
    logger.info({ clientDomain }, "No planned gap analyses — executor idle");
    return;
  }

  logger.info({ clientDomain, count: plannedGaps.length }, "Recording surpass plan proposals");

  for (const gap of plannedGaps) {
    const surpassPlan = (gap.surpassPlan as SurpassAction[]) ?? [];
    const autonomousActions = surpassPlan.filter((a) => a.autonomous && a.status === "pending");

    let recorded = 0;
    for (const action of autonomousActions) {
      if ((await recordSurpassProposal(action, gap, clientId, siteTarget)) === "recorded") {
        recorded += 1;
      }
    }

    // If there were proposals to record and none persisted, do NOT advance the
    // gap — the next run only re-selects status='planned', so advancing would
    // silently lose the planned work. Leave it 'planned' so it is retried.
    if (autonomousActions.length > 0 && recorded === 0) {
      logger.error(
        { gapId: gap.id, keyword: gap.keyword, attempts: autonomousActions.length },
        "No proposal could be recorded for gap — leaving status=planned for retry",
      );
      continue;
    }

    await db
      .update(schema.gapAnalyses)
      .set({ status: "proposed" })
      .where(eq(schema.gapAnalyses.id, gap.id));
  }
}

/**
 * Infer the execution-policy action type from a free-text action description.
 * Maps common patterns to ACTION_TAXONOMY keys.
 */
function inferActionType(actionText: string): string {
  const lower = actionText.toLowerCase();
  if (lower.includes("meta title") || lower.includes("title tag")) return "meta_title_update";
  if (lower.includes("meta description") || lower.includes("description"))
    return "meta_description_update";
  if (lower.includes("h1") || lower.includes("heading")) return "heading_optimization";
  if (lower.includes("faq") || lower.includes("question")) return "faq_content_update";
  if (lower.includes("schema") || lower.includes("json-ld") || lower.includes("structured data"))
    return "schema_markup_injection";
  if (lower.includes("content") || lower.includes("rewrite")) return "page_content_rewrite";
  if (lower.includes("internal link")) return "internal_link_add";
  return "competitor_surpass_execute";
}

export function registerPlanExecutorHandlers(scheduler: Scheduler): void {
  scheduler.registerHandler("serp:execute-surpass-plans", executeSurpassPlans);
  logger.info("Plan executor handler registered");
}
