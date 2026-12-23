/* L9_META
 * layer: core
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Execution Policy Engine
 *
 * An action needs human approval when any of these holds:
 *   1. its risk level is CRITICAL (site redesign, strategy overhaul, bulk delete);
 *   2. it reaches a third party, publishes or rewrites public content, deletes
 *      or merges a page, or disavows links (APPROVAL_REQUIRED_ACTIONS), whatever
 *      its risk level;
 *   3. its risk level is above AUTO_EXECUTE_THRESHOLD (default `high`).
 * Everything else auto-executes: the operator keeps daily backups, so the worst
 * case is a rollback. A rollback cannot recall an email, which is why (2) exists.
 *
 * Budget is handled by the LLM port spend ceilings (ADR-0018) — this module only handles action approval.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { and, eq } from "drizzle-orm";
import { getConfig } from "./config.js";
import { getDb, schema } from "./database/index.js";
import { createModuleLogger } from "./logger.js";

const logger = createModuleLogger("execution-policy");

// ═══════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════

export type RiskLevel = "low" | "medium" | "high" | "critical";
export type ActionStatus =
  | "auto_executed"
  | "pending_approval"
  | "approved"
  | "rejected"
  | "expired";

export interface ActionProposal {
  clientId: string;
  module: string;
  action: string;
  description: string;
  rationale: string;
  triggeredBy: string; // e.g., "competitor:roofingpros.com overtook position #1"
  riskLevel: RiskLevel;
  reversible: boolean;
  options?: ActionOption[];
  aiRecommendation?: string;
  aiConfidence?: number; // 0-1
  estimatedImpact?: string;
  metadata?: Record<string, unknown>;
}

export interface ActionOption {
  id: string;
  label: string;
  description: string;
  riskLevel: RiskLevel;
  reversible: boolean;
  recommended: boolean;
  confidence: number;
}

export interface ExecutionDecision {
  execute: boolean;
  reason: string;
  requiresApproval: boolean;
}

// ═══════════════════════════════════════════════════════════════
// ACTION TAXONOMY — classified by risk
// ═══════════════════════════════════════════════════════════════

const ACTION_CLASSIFICATION: Record<string, { riskLevel: RiskLevel; reversible: boolean }> = {
  // Risk and reversibility only. APPROVAL_REQUIRED_ACTIONS below holds some of
  // these for approval whatever their risk level.

  // LOW RISK — auto-execute
  internal_link_adjustment: { riskLevel: "low", reversible: true },
  internal_link_add: { riskLevel: "low", reversible: true },
  meta_description_update: { riskLevel: "low", reversible: true },
  meta_title_update: { riskLevel: "low", reversible: true },
  schema_markup_injection: { riskLevel: "low", reversible: true },
  schema_markup_update: { riskLevel: "low", reversible: true },
  faq_content_update: { riskLevel: "low", reversible: true },
  faq_content_add: { riskLevel: "low", reversible: true },
  blog_post_draft: { riskLevel: "low", reversible: true },
  blog_post_publish: { riskLevel: "low", reversible: true },
  blog_post_update: { riskLevel: "low", reversible: true },
  citation_submission: { riskLevel: "low", reversible: false },
  image_alt_text_update: { riskLevel: "low", reversible: true },
  heading_optimization: { riskLevel: "low", reversible: true },
  sitemap_regenerate: { riskLevel: "low", reversible: true },
  canonical_tag_set: { riskLevel: "low", reversible: true },

  // MEDIUM RISK — auto-execute (operator has backups)
  title_tag_update: { riskLevel: "medium", reversible: true },
  content_rewrite: { riskLevel: "medium", reversible: true },
  cta_copy_rewrite: { riskLevel: "medium", reversible: true },
  page_content_rewrite: { riskLevel: "medium", reversible: true },
  nav_link_reposition: { riskLevel: "medium", reversible: true },
  outreach_email_send: { riskLevel: "medium", reversible: false },
  guest_post_pitch: { riskLevel: "medium", reversible: false },
  haro_response: { riskLevel: "medium", reversible: false },
  directory_submission: { riskLevel: "medium", reversible: false },
  content_syndication: { riskLevel: "medium", reversible: false },
  social_post_publish: { riskLevel: "medium", reversible: true },
  page_speed_optimization: { riskLevel: "medium", reversible: true },
  css_performance_fix: { riskLevel: "medium", reversible: true },
  competitor_surpass_execute: { riskLevel: "medium", reversible: true },
  page_priority_change: { riskLevel: "medium", reversible: true },
  robots_txt_update: { riskLevel: "medium", reversible: true },

  // HIGH RISK — auto-execute (operator has daily backups, worst case = rollback)
  url_slug_change: { riskLevel: "high", reversible: false },
  page_redirect_301: { riskLevel: "high", reversible: false },
  url_redirect: { riskLevel: "high", reversible: true },
  nav_item_remove: { riskLevel: "high", reversible: true },
  page_noindex_set: { riskLevel: "high", reversible: true },
  backlink_disavow: { riskLevel: "high", reversible: false },
  service_page_merge: { riskLevel: "high", reversible: false },
  page_removal_from_nav: { riskLevel: "high", reversible: true },
  disavow_link: { riskLevel: "high", reversible: false },
  page_deletion: { riskLevel: "high", reversible: false },

  // CRITICAL — ALWAYS requires approval (structural/catastrophic)
  site_redesign: { riskLevel: "critical", reversible: false },
  seo_strategy_overhaul: { riskLevel: "critical", reversible: false },
  domain_migration: { riskLevel: "critical", reversible: false },
  domain_change: { riskLevel: "critical", reversible: false },
  bulk_page_delete: { riskLevel: "critical", reversible: false },
  bulk_redirect_change: { riskLevel: "critical", reversible: false },
  hosting_migration: { riskLevel: "critical", reversible: false },
};

/**
 * Actions a person approves at every risk level and every threshold, because a
 * rollback does not undo them: the message was read, the content was public, or
 * the page's standing or the link's credit is already lost.
 */
export const APPROVAL_REQUIRED_ACTIONS: ReadonlySet<string> = new Set([
  // Reach a third party
  "outreach_email_send",
  "guest_post_pitch",
  "haro_response",
  "directory_submission",
  "citation_submission",
  "content_syndication",
  "social_post_publish",
  // Publish or rewrite public content
  "blog_post_publish",
  "blog_post_update",
  "content_rewrite",
  "page_content_rewrite",
  "cta_copy_rewrite",
  // Irreversible: removes or merges pages, or disowns links at the search engine
  "page_deletion",
  "service_page_merge",
  "backlink_disavow",
  "disavow_link",
]);

// ═══════════════════════════════════════════════════════════════
// DECISION ENGINE
// ═══════════════════════════════════════════════════════════════

/** Risk levels in ascending order. */
const RISK_ORDER: readonly RiskLevel[] = ["low", "medium", "high", "critical"];

/**
 * Whether a risk level is at or below the threshold. A level outside the
 * taxonomy (one a model wrote, for example) is not, so it needs approval.
 */
function withinThreshold(riskLevel: RiskLevel, threshold: RiskLevel): boolean {
  const rank = RISK_ORDER.indexOf(riskLevel);
  return rank !== -1 && rank <= RISK_ORDER.indexOf(threshold);
}

/**
 * Determines whether an action should be auto-executed or queued for approval,
 * by the three rules in this file's header.
 *
 * This is the only gate. Budget throttling is handled by the LLM port (ADR-0018).
 */
export function evaluateExecution(proposal: ActionProposal): ExecutionDecision {
  const { riskLevel } = proposal;

  // CRITICAL needs approval at every threshold.
  if (riskLevel === "critical") {
    return {
      execute: false,
      reason:
        `CRITICAL action requires operator approval: ${proposal.action}. ` +
        `This affects site structure at scale and cannot be safely rolled back.`,
      requiresApproval: true,
    };
  }

  if (APPROVAL_REQUIRED_ACTIONS.has(proposal.action)) {
    return {
      execute: false,
      reason:
        `Operator approval required: ${proposal.action} reaches a third party, ` +
        `changes public content, or cannot be undone.`,
      requiresApproval: true,
    };
  }

  const threshold = getConfig().AUTO_EXECUTE_THRESHOLD;
  if (!withinThreshold(riskLevel, threshold)) {
    return {
      execute: false,
      reason:
        `Operator approval required: [${riskLevel}] action ${proposal.action} ` +
        `is not within AUTO_EXECUTE_THRESHOLD=${threshold}.`,
      requiresApproval: true,
    };
  }

  // EVERYTHING ELSE: AUTO-EXECUTE
  return {
    execute: true,
    reason:
      `Auto-executing [${riskLevel}] action: ${proposal.action}. ` +
      `Rationale: ${proposal.rationale}`,
    requiresApproval: false,
  };
}

// ═══════════════════════════════════════════════════════════════
// ACTION CLASSIFICATION
// ═══════════════════════════════════════════════════════════════

/**
 * Classifies an action string into risk level and reversibility.
 * Falls back to medium/reversible for unknown actions (safe for max autonomy).
 */
export function classifyAction(actionType: string): { riskLevel: RiskLevel; reversible: boolean } {
  const classification = ACTION_CLASSIFICATION[actionType];
  if (classification) return classification;

  // Unknown action → default to medium/reversible (auto-execute)
  logger.warn(
    { actionType },
    "Unknown action type — defaulting to medium/reversible (auto-execute)",
  );
  return { riskLevel: "medium", reversible: true };
}

/**
 * Proposal origins whose unknown actions FAIL CLOSED to critical/irreversible.
 *
 * The permissive default above is safe for the hand-written module jobs it was
 * designed for: a human adds the action string and its classification in the
 * same edit, so an unclassified action there is a typo caught in review. It is
 * NOT safe for a plane that composes proposals at runtime, where an
 * unclassified action is not a typo but a gap — and where the default's
 * `medium/reversible` is precisely the band that AUTO-EXECUTES. The most
 * dangerous case would be the quietest one.
 *
 * Failing closed inverts that: an unrecognised action from a composing origin
 * becomes CRITICAL, which routes it to the approval queue instead of to
 * execution. The cost of a mistake becomes an operator seeing a proposal they
 * did not expect, rather than a change nobody chose.
 *
 * Keyed on `triggeredBy`, NOT on `module`. This is the load-bearing detail: an
 * intelligence-plane proposal carries the module that will EXECUTE it
 * (`web-vitals`, `link-building`, …), never the plane that composed it, so a
 * module-keyed check would match nothing and provide the appearance of a
 * control without the control. `triggeredBy` is set to `intelligence:<type>:<fingerprint>`
 * at the single site in `action-planner.ts` that builds these proposals.
 *
 * This is a backstop, not the primary control. The plane's own allow-list
 * (`allowedActionsFor`, asserted at import) should stop an unknown action ever
 * reaching here. Both exist because that allow-list protects the paths it knows
 * about, and this protects the ones it does not.
 */
const FAIL_CLOSED_ORIGIN_PREFIXES: readonly string[] = ["intelligence:"];

/** Whether a proposal was composed at runtime rather than hand-written. */
export function isComposedOrigin(triggeredBy: string): boolean {
  return FAIL_CLOSED_ORIGIN_PREFIXES.some((prefix) => triggeredBy.startsWith(prefix));
}

/**
 * Classify an action, taking the proposal's ORIGIN into account.
 *
 * Prefer this over `classifyAction` at every call site that knows where the
 * proposal came from. `classifyAction` is retained for callers that genuinely
 * have only an action string, and its permissive default is why this exists.
 */
export function classifyActionForOrigin(
  triggeredBy: string,
  actionType: string,
): { riskLevel: RiskLevel; reversible: boolean } {
  const classification = ACTION_CLASSIFICATION[actionType];
  if (classification) return classification;

  if (isComposedOrigin(triggeredBy)) {
    logger.warn(
      { triggeredBy, actionType },
      "Unknown action from a composed origin — failing closed to critical/irreversible (requires approval)",
    );
    return { riskLevel: "critical", reversible: false };
  }

  return classifyAction(actionType);
}

/**
 * Create a fully-classified proposal from raw action data.
 */
export function createProposal(params: {
  clientId: string;
  module: string;
  action: string;
  description: string;
  rationale: string;
  triggeredBy: string;
  estimatedImpact?: string;
  options?: ActionOption[];
  aiRecommendation?: string;
  aiConfidence?: number;
  metadata?: Record<string, unknown>;
}): ActionProposal {
  // Origin-aware: an unrecognised action from a composed origin fails closed to
  // the approval queue rather than falling into the auto-execute band.
  const { riskLevel, reversible } = classifyActionForOrigin(params.triggeredBy, params.action);

  return {
    ...params,
    riskLevel,
    reversible,
  };
}

// ═══════════════════════════════════════════════════════════════
// ACTION LOG — persist all decisions for weekly report
// ═══════════════════════════════════════════════════════════════

/**
 * Log an action and its execution decision to the database.
 * Used by the weekly report to show "what was done and why."
 *
 * Pass `db` a transaction to commit the record together with the caller's own
 * writes; by default it is written on the shared connection.
 */
export async function logAction(
  proposal: ActionProposal,
  decision: ExecutionDecision,
  db: Pick<ReturnType<typeof getDb>, "insert"> = getDb(),
): Promise<string> {
  const [record] = await db
    .insert(schema.actionLog)
    .values({
      clientId: proposal.clientId,
      module: proposal.module,
      action: proposal.action,
      description: proposal.description,
      rationale: proposal.rationale,
      triggeredBy: proposal.triggeredBy,
      riskLevel: proposal.riskLevel,
      reversible: proposal.reversible,
      status: decision.execute ? "auto_executed" : "pending_approval",
      // `options` is a jsonb column, so Drizzle serializes the value itself.
      // JSON.stringify()-ing first stored a JSON *string* inside a JSON column:
      // reading it back yielded "[{\"id\":...}]" rather than an array, so every
      // consumer had to know to parse twice. Pass the array through.
      options: proposal.options ?? null,
      aiRecommendation: proposal.aiRecommendation,
      aiConfidence: proposal.aiConfidence,
      estimatedImpact: proposal.estimatedImpact ?? null,
      metadata: proposal.metadata || {},
    })
    .returning({ id: schema.actionLog.id });

  logger.info(
    {
      actionId: record.id,
      client: proposal.clientId,
      action: proposal.action,
      risk: proposal.riskLevel,
      reversible: proposal.reversible,
      autoExecuted: decision.execute,
      reason: decision.reason,
    },
    `Action ${decision.execute ? "auto-executed" : "queued for approval"}`,
  );

  return record.id;
}

// ═══════════════════════════════════════════════════════════════
// APPROVAL QUEUE — for operator dashboard
// ═══════════════════════════════════════════════════════════════

/**
 * Get all pending approval items: every action `evaluateExecution` held, and the
 * proposal-only records of `serp:execute-surpass-plans` at any risk level.
 */
export async function getPendingApprovals(clientId?: string): Promise<unknown[]> {
  const db = getDb();

  const conditions = [eq(schema.actionLog.status, "pending_approval")];

  if (clientId) {
    conditions.push(eq(schema.actionLog.clientId, clientId));
  }

  const rows = await db
    .select()
    .from(schema.actionLog)
    .where(and(...conditions))
    .orderBy(schema.actionLog.createdAt);

  return rows;
}

/**
 * Approve a pending action (called from operator dashboard).
 */
export async function approveAction(actionId: string): Promise<void> {
  const db = getDb();
  await db
    .update(schema.actionLog)
    .set({ status: "approved", resolvedAt: new Date() })
    .where(eq(schema.actionLog.id, actionId));

  logger.info({ actionId }, "Action approved by operator — will execute on next cycle");
}

/**
 * Reject a pending action (called from operator dashboard).
 */
export async function rejectAction(actionId: string): Promise<void> {
  const db = getDb();
  await db
    .update(schema.actionLog)
    .set({ status: "rejected", resolvedAt: new Date() })
    .where(eq(schema.actionLog.id, actionId));

  logger.info({ actionId }, "Action rejected by operator");
}
