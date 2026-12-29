/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The step from "an answer engine does not cite this page" to a site change an
 * operator can accept (ADR-0014, ADR-0021).
 *
 * The drafted questions and answers become one proposal-only `action_log` row for
 * the page that owns them. From there everything is the existing release loop: the
 * operator accepts or rejects it, Website-Bot imports it, a person edits the site's
 * specification, the compiler rebuilds the page, and the release that ships it
 * starts the measurement. SEO-Bot writes no page and no markup.
 */

import { IMPROVEMENT_TEXT_LIMITS } from "@quantum-l9/bot-interop";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import {
  type ActionProposal,
  createProposal,
  type ExecutionDecision,
  logAction,
} from "../../core/execution-policy.js";
import { loadEarlierFailures, withEarlierFailure } from "../../intelligence/earlier-failures.js";
import { normalizePageKey } from "../../intelligence/types.js";
import { firstCitationRunSql } from "./citation-run-store.js";
import type { FaqDraft } from "./faq-ownership.js";

const MODULE = "aeo-geo";
const ACTION = "faq_content_add";
const DAY_MS = 86_400_000;

/** How old an observation may be and still say what an engine cites now. */
export const FAQ_EVIDENCE_MAX_AGE_DAYS = 30;

/** Most observations one proposal names as its evidence. */
const MAX_OBSERVATIONS = 10;

type Reader = Pick<ReturnType<typeof getDb>, "select">;

/** One stored citation check. */
export interface QueryObservation {
  readonly id: string;
  readonly query: string;
  readonly cited: boolean;
  readonly checkedAt: Date;
}

/** Rows newest first, reduced to the newest of each query. */
export function latestPerQuery(rows: readonly QueryObservation[]): QueryObservation[] {
  const latest = new Map<string, QueryObservation>();
  for (const row of rows) if (!latest.has(row.query)) latest.set(row.query, row);
  return [...latest.values()];
}

/**
 * What the engine last showed for each query, within the evidence window. Only rows
 * written since this client's first recorded run count: older ones matched the client
 * by substring and took an empty reply for "not cited".
 */
export async function latestObservations(
  clientId: string,
  platform: string,
  now: Date,
): Promise<QueryObservation[]> {
  const table = schema.aeoCitations;
  const rows = await getDb()
    .select({
      id: table.id,
      query: table.query,
      cited: table.cited,
      checkedAt: table.checkedAt,
    })
    .from(table)
    .where(
      and(
        eq(table.clientId, clientId),
        eq(table.platform, platform),
        gte(table.checkedAt, new Date(now.getTime() - FAQ_EVIDENCE_MAX_AGE_DAYS * DAY_MS)),
        sql`${table.checkedAt} >= ${firstCitationRunSql(clientId)}`,
      ),
    )
    .orderBy(desc(table.checkedAt));
  return latestPerQuery(rows);
}

/** Pages with an FAQ proposal of this module that no release has carried out yet. */
export async function openFaqProposalPages(
  clientId: string,
  db: Reader = getDb(),
): Promise<Set<string>> {
  const { actionLog } = schema;
  const rows = await db
    .select({ metadata: actionLog.metadata })
    .from(actionLog)
    .where(
      and(
        eq(actionLog.clientId, clientId),
        eq(actionLog.module, MODULE),
        eq(actionLog.action, ACTION),
        sql`(${actionLog.status} = 'pending_approval'
             OR (${actionLog.status} = 'approved' AND ${actionLog.executedAt} IS NULL))`,
      ),
    );
  const pages = new Set<string>();
  for (const { metadata } of rows) {
    const { clientUrl } = (metadata ?? {}) as { clientUrl?: unknown };
    const page = typeof clientUrl === "string" ? normalizePageKey(clientUrl) : null;
    if (page) pages.add(page);
  }
  return pages;
}

/**
 * The exact text proposed: whole questions with their answers, in order, as many as
 * the shared contract carries. An answer cut in half would be a different claim.
 */
export function proposedFaqText(drafts: readonly FaqDraft[]): {
  text: string;
  included: FaqDraft[];
} {
  const included: FaqDraft[] = [];
  let text = "";
  for (const draft of drafts) {
    const next = `${text}${text ? "\n\n" : ""}Q: ${draft.question}\nA: ${draft.answer}`;
    if (next.length > IMPROVEMENT_TEXT_LIMITS.proposed_value) break;
    text = next;
    included.push(draft);
  }
  return { text, included };
}

export interface FaqProposalInput {
  readonly clientId: string;
  readonly routeId: string;
  readonly pageUrl: string;
  readonly platform: string;
  readonly drafts: readonly FaqDraft[];
  /** The un-cited observations this page owns, newest first. */
  readonly observations: readonly QueryObservation[];
}

/**
 * The proposal for one page; pure. It names the engine's citation rate as its measure
 * and no keyword: search position is not what it sets out to change.
 */
export function faqProposal(input: FaqProposalInput): ActionProposal {
  const { text, included } = proposedFaqText(input.drafts);
  const observations = input.observations.slice(0, MAX_OBSERVATIONS);
  const page = normalizePageKey(input.pageUrl);
  const asked = observations
    .map(({ query, checkedAt }) => `"${query}" (${checkedAt.toISOString().slice(0, 10)})`)
    .join(", ");
  return createProposal({
    clientId: input.clientId,
    module: MODULE,
    action: ACTION,
    description: `Add ${included.length} question(s) with answers to the FAQ on ${page}, written from that page's verified facts.`,
    rationale:
      `${input.platform}'s API answered without citing the site: ${asked}. ` +
      `The aim is a higher citation rate on ${input.platform} over all the client's questions; this page alone is not measured.`,
    triggeredBy: `answer-engine-observation:${input.platform}`,
    metadata: {
      proposalOnly: true,
      clientUrl: input.pageUrl,
      routeId: input.routeId,
      proposedValue: text,
      measurement: { metric: "aeo_citation_rate", platform: input.platform },
      observations: observations.map(({ id, query, checkedAt }) => ({
        id,
        query,
        observedAt: checkedAt.toISOString(),
      })),
    },
  });
}

/** Fixed: an FAQ is a site change, and only Website-Bot makes those. */
const PROPOSAL_ONLY_DECISION: ExecutionDecision = {
  execute: false,
  reason: "Proposal only: an FAQ is a site change, and Website-Bot makes those.",
  requiresApproval: true,
};

/**
 * Store the drafts and their proposal together, or neither. Null when the page
 * already has an open proposal: the client's lock makes two runs at once see each
 * other's.
 */
export async function recordFaqProposal(input: FaqProposalInput): Promise<string | null> {
  const lock = JSON.stringify(["faq-proposal", input.clientId]);
  const proposal = withEarlierFailure(
    faqProposal(input),
    await loadEarlierFailures(input.clientId),
  );
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
    const page = normalizePageKey(input.pageUrl);
    if (page && (await openFaqProposalPages(input.clientId, tx)).has(page)) return null;
    await tx.insert(schema.faqOptimizations).values({
      clientId: input.clientId,
      pageUrl: input.pageUrl,
      questions: proposedFaqText(input.drafts).included.map((faq) => ({
        ...faq,
        route_id: input.routeId,
        provenance: {
          kind: "uncited_query",
          queries: input.observations.map(({ query }) => query),
        },
      })),
      schemaInjected: false,
    });
    return logAction(proposal, PROPOSAL_ONLY_DECISION, tx);
  });
}
