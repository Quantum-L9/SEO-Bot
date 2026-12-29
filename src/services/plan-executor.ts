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
import {
  type ActionProposal,
  createProposal,
  type ExecutionDecision,
  logAction,
} from "../core/execution-policy.js";
import { createModuleLogger } from "../core/logger.js";
import type { Scheduler } from "../core/scheduler.js";
import {
  type EarlierFailure,
  loadEarlierFailures,
  withEarlierFailure,
} from "../intelligence/earlier-failures.js";
import type { SurpassAction } from "../types/index.js";
import {
  type SiteDeploymentConfig,
  siteConfigFromClient,
  siteConfigFromEnv,
} from "./site-deployment.js";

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

/**
 * The high/medium/low level an action's `impact` states, or undefined.
 *
 * The plan is unvalidated LLM JSON, so `impact` may be a sentence, and
 * `action_log.estimated_impact` is varchar(20): stored raw, one long value would
 * fail the insert on every run. The rationale keeps the original wording.
 */
function impactLevel(impact: unknown): string | undefined {
  if (typeof impact !== "string") return undefined;
  return /^\s*(high|medium|low)\b/i.exec(impact)?.[1].toLowerCase();
}

type GapAnalysisRow = typeof schema.gapAnalyses.$inferSelect;

/**
 * Describe a single autonomous surpass action as a proposal. Nothing is
 * dispatched: the page path and proposed value are carried in the record's
 * metadata for whoever applies it.
 */
function surpassProposal(
  action: SurpassAction,
  gap: GapAnalysisRow,
  clientId: string,
  siteTarget: SiteDeploymentConfig,
): ActionProposal {
  const actionType = inferActionType(action.action);
  return createProposal({
    clientId,
    module: "serp-intelligence",
    action: actionType,
    description: action.action,
    rationale: `Surpass plan for keyword: ${gap.keyword}. Impact: ${action.impact}, Effort: ${action.effort}`,
    triggeredBy: `gap-analysis:${gap.keyword}`,
    estimatedImpact: impactLevel(action.impact),
    metadata: {
      proposalOnly: true,
      keyword: gap.keyword,
      clientUrl: gap.clientUrl ?? null,
      targetRepo: siteTarget.websiteBotRepo || null,
      sourceBranch: siteTarget.sourceBranch,
      targetPath: gap.clientUrl ? urlToFilePath(gap.clientUrl) : null,
      proposedValue: VALUE_BEARING_ACTIONS.has(actionType) ? extractValue(action.action) : null,
      // The analysis behind the proposal, dated here because its row may be pruned.
      gapAnalysisId: gap.id,
      gapAnalysedAt: gap.generatedAt.toISOString(),
    },
  });
}

/**
 * Record every autonomous action of one gap and move the gap to 'proposed', in
 * one transaction. A failed insert rolls the gap back to 'planned' with none of
 * its proposals recorded, so the next run starts it clean, and a worker lost
 * before the commit leaves nothing behind for a re-run to duplicate.
 *
 * The status change goes first because it is also the claim: a concurrent run
 * waits on the row, then matches nothing and records nothing.
 */
async function recordGapProposals(
  gap: GapAnalysisRow,
  clientId: string,
  siteTarget: SiteDeploymentConfig,
  failures: readonly EarlierFailure[],
): Promise<void> {
  const surpassPlan = (gap.surpassPlan as SurpassAction[]) ?? [];
  const proposals = surpassPlan
    .filter((action) => action.autonomous && action.status === "pending")
    .map((action) =>
      withEarlierFailure(surpassProposal(action, gap, clientId, siteTarget), failures),
    );

  const recorded = await getDb().transaction(async (tx) => {
    const claimed = await tx
      .update(schema.gapAnalyses)
      .set({ status: "proposed" })
      .where(
        and(
          eq(schema.gapAnalyses.id, gap.id),
          eq(schema.gapAnalyses.clientId, clientId),
          eq(schema.gapAnalyses.status, "planned"),
        ),
      )
      .returning({ id: schema.gapAnalyses.id });
    if (claimed.length === 0) return 0;

    for (const proposal of proposals) {
      await logAction(proposal, PROPOSAL_ONLY_DECISION, tx);
    }
    return proposals.length;
  });

  logger.info({ keyword: gap.keyword, recorded }, "Surpass proposals recorded (not applied)");
}

/**
 * BullMQ job handler. Reads the client's status='planned' gap analyses, records
 * each autonomous action as a proposal, and marks the gap 'proposed'. It makes
 * no outbound request and applies nothing. A gap that cannot be recorded stays
 * 'planned' and does not stop the others, but the job then fails.
 */
export async function executeSurpassPlans(job: Job): Promise<void> {
  const { clientId, clientDomain } = job.data;
  if (!clientId) return;

  // Names the site the proposals are about (non-secret, `dryRun` always true).
  // The scheduler fan-out attaches `clients.config` as `job.data.clientConfig`;
  // never assume it is present. A client that names no repository falls back to
  // the single-tenant env target (WEBSITE_BOT_REPO, SITE_SOURCE_BRANCH).
  const clientTarget = siteConfigFromClient(job.data.clientConfig);
  const siteTarget = clientTarget.websiteBotRepo ? clientTarget : siteConfigFromEnv();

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

  const earlier = await loadEarlierFailures(clientId);
  const failures: Array<{ keyword: string; error: unknown }> = [];
  for (const gap of plannedGaps) {
    try {
      await recordGapProposals(gap, clientId, siteTarget, earlier);
    } catch (error: unknown) {
      failures.push({ keyword: gap.keyword, error });
      logger.error(
        {
          gapId: gap.id,
          keyword: gap.keyword,
          error: error instanceof Error ? error.message : String(error),
        },
        "Recording the gap's surpass proposals failed — left status=planned",
      );
    }
  }

  if (failures.length > 0) {
    const [{ error }] = failures;
    throw new Error(
      `Surpass proposals not recorded for ${failures.length} of ${plannedGaps.length} gap(s) ` +
        `(${failures.map((f) => f.keyword).join(", ")}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** A verb, then internal links as its object: "add 3 contextual internal links to …". */
const LEADS_WITH_INTERNAL_LINKS =
  /^\W*(?:add|build|create|include|insert|place)\s+(?:(?!and\b|with\b|that\b|for\b|about\b)[\w-]+\s+){0,3}internal links?\b/;

/**
 * Infer the execution-policy action type from a free-text action description.
 * Maps common patterns to ACTION_TAXONOMY keys.
 */
export function inferActionType(actionText: string): string {
  const lower = actionText.toLowerCase();
  // What the instruction opens with is what it asks for. The page it names ("… to the
  // content page", "… from the FAQ") must not decide the type.
  if (LEADS_WITH_INTERNAL_LINKS.test(lower) && !/\b(?:re)?writ(?:e|ing)\b/.test(lower))
    return "internal_link_add";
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
