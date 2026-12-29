/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * What was already tried and did not work, for the jobs that write a new text each time.
 *
 * The planner has one remedy per finding, so there a failure stops the repeat
 * (`loadFailedRemedies`). A new title is not the old title, and an FAQ is judged by the
 * engine's rate over all questions, so here a failure stops nothing: it is put before the
 * model that writes the plan and before the person who decides.
 */

import { and, desc, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../core/database/index.js";
import type { ActionProposal } from "../core/execution-policy.js";
import { measurementFromProposal } from "./lifecycle.js";
import { marketOfOpportunity } from "./outcome-attributor.js";

export interface EarlierFailure {
  readonly action: string;
  readonly targetMetric: string;
  readonly entityId: string;
  readonly learnings: string;
  readonly measuredOn: string;
}

/**
 * This client's changes whose latest verdict was `declined` or `unchanged`, newest first:
 * one per action, metric and entity. These jobs' proposals are judged in the primary
 * search market, so a verdict from another one is left out.
 */
export async function loadEarlierFailures(clientId: string): Promise<EarlierFailure[]> {
  const {
    actionLog,
    intelligenceDecisions: decisions,
    intelligenceExperiments: experiments,
    intelligenceOpportunities: opportunities,
  } = schema;
  const rows = await getDb()
    .select({
      action: actionLog.action,
      targetMetric: experiments.targetMetric,
      entityId: experiments.entityId,
      measurementEnd: experiments.measurementEnd,
      result: experiments.result,
      targetKeyword: opportunities.targetKeyword,
      evidence: opportunities.evidence,
    })
    .from(experiments)
    .innerJoin(actionLog, sql`${actionLog.metadata} ->> 'experiment_id' = ${experiments.id}::text`)
    .leftJoin(decisions, eq(decisions.id, experiments.decisionId))
    .leftJoin(opportunities, eq(opportunities.id, decisions.opportunityId))
    .where(and(eq(experiments.clientId, clientId), eq(experiments.status, "measured")))
    .orderBy(desc(experiments.measurementEnd));

  const seen = new Set<string>();
  const failures: EarlierFailure[] = [];
  for (const { action, targetMetric, entityId, measurementEnd, result, ...opener } of rows) {
    if (marketOfOpportunity(opener) !== null) continue;
    const key = JSON.stringify([action, targetMetric, entityId]);
    if (seen.has(key)) continue;
    seen.add(key);
    const { verdict, learnings } = result as { verdict?: string; learnings?: string };
    if (verdict !== "declined" && verdict !== "unchanged") continue;
    const measuredOn = measurementEnd.toISOString().slice(0, 10);
    failures.push({ action, targetMetric, entityId, learnings: learnings ?? "", measuredOn });
  }
  return failures;
}

/** The proposal, with an earlier failure of the same kind of change at the start of its rationale. */
export function withEarlierFailure(
  proposal: ActionProposal,
  failures: readonly EarlierFailure[],
): ActionProposal {
  const plan = measurementFromProposal(proposal.action, proposal.metadata);
  const failed = failures.find(
    (failure) =>
      failure.action === proposal.action &&
      failure.targetMetric === plan?.targetMetric &&
      failure.entityId === plan.entityId,
  );
  if (!failed) return proposal;
  // First, because Website-Bot gets a rationale cut at a fixed length.
  const note = `The same kind of change was tried before and did not work (measured ${failed.measuredOn}). ${failed.learnings}`;
  return { ...proposal, rationale: `${note.trimEnd()}\n\n${proposal.rationale}` };
}

/** The lines a plan for `keyword` is written with, or an empty string when nothing failed. */
export function failuresForKeyword(failures: readonly EarlierFailure[], keyword: string): string {
  const lines = failures
    .filter(
      ({ targetMetric, entityId }) => targetMetric === "serp_position" && entityId === keyword,
    )
    .map(
      ({ action, measuredOn, learnings }) => `- ${action}, measured ${measuredOn}: ${learnings}`,
    );
  if (lines.length === 0) return "";
  return `
Already released for this keyword, measured, and without success. Do not plan the same change again; a change of the same kind must differ in substance and say how:
${lines.join("\n")}
`;
}
