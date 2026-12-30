/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Module 3: AEO/GEO Engine
 * (Answer Engine Optimization / Generative Engine Optimization)
 *
 * Capabilities:
 * - FAQ optimization for AI citation on the route that owns each query's
 *   information need (the client's sealed PageContentContract), answered from
 *   that route's verified facts only — no invented numbers or data
 * - One site-change proposal per such route, for the operator to accept; the
 *   FAQPage markup is Website-Bot's, compiled from the questions the page shows
 * - Conversational query targeting
 * - Self-query feedback loop (checks if an answer engine cites the client) over a
 *   fixed question set; a check that could not observe the engine is
 *   "unobserved", never "not cited"
 * - Monthly freshness updates
 *
 * Token Budget:
 * - checkCitations: none (questions are read, citations are matched by rule)
 * - optimizeFaqs: ~6000 strategic tokens (monthly content generation)
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { PageContentContractV1 } from "@quantum-l9/bot-interop";
import type { Job } from "bullmq";
import { and, desc, eq } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import { nothingToDo } from "../../core/nothing-to-do.js";
import type { Scheduler } from "../../core/scheduler.js";
import { normalizePageKey } from "../../intelligence/types.js";
import { generateText } from "../../llm/module-calls.js";
import { getNotificationService } from "../../services/notifications.js";
import { scheduledSpend } from "../../services/scheduled-dataforseo.js";
import { type AnswerEngineObservationPort, getAnswerEnginePort } from "./answer-engine-port.js";
import {
  bareHosts,
  type CitationObservation,
  type CitationParties,
  citationTotals,
  classifyCitations,
  clientHosts,
  isZeroCitationResult,
} from "./citation-attribution.js";
import { citationQuerySet } from "./citation-queries.js";
import { citationRunEvidence, recordCitationRun } from "./citation-run-store.js";
import { registerDiscoverabilityAeoHandlers } from "./discoverability-citations.js";

// Route-owned FAQ optimization (campaign 10).
import {
  acceptFaqDrafts,
  assignQueriesToRoutes,
  FAQ_OPTIMIZATION_SYSTEM_PROMPT,
  faqDestination,
  faqOptimizationUserPrompt,
  parseFaqReply,
} from "./faq-ownership.js";
import {
  latestObservations,
  openFaqProposalPages,
  proposedFaqText,
  recordFaqProposal,
} from "./faq-proposal.js";

/**
 * What one citation-check run did. `not_configured` is the typed result when
 * the answer engine's key is absent (ADR-0018, campaign 8 Q4): no query is
 * sent, no "not cited" row is stored, and no zero-citation alert is raised,
 * because nothing was measured.
 */
export type CitationCheckOutcome =
  | {
      status: "checked";
      /** Checks that observed the engine (cited or not). */
      totalChecked: number;
      citedCount: number;
      /** Checks that could not observe the engine: neither cited nor un-cited. */
      unobservedCount: number;
    }
  | { status: "not_configured"; engine: "perplexity"; key: "PERPLEXITY_API_KEY" }
  /**
   * Nothing was asked: no client; no usable client host, so no citation could be
   * attributed; or no declared query, content plan or keyword to ask about.
   */
  | { status: "skipped"; reason: "no_client" | "no_client_host" | "no_queries" };

const logger = createModuleLogger("aeo-geo");

// ─── Self-Query: Check if the Answer Engine Cites the Client ─────────────────

async function checkAiCitation(
  port: AnswerEngineObservationPort,
  query: string,
  parties: CitationParties,
): Promise<CitationObservation> {
  const platform = port.engine;
  try {
    // Provider identity is legitimate here: the answer engine itself is the
    // measurement subject. The call is confined behind AnswerEngineObservationPort.
    const observation = await port.observe(query);
    return classifyCitations(platform, query, parties, observation);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.error({ platform, query, error: reason }, "Citation check failed; result unobserved");
    // A failed check is not a negative result: it is never stored as "not cited".
    return { status: "unobserved", platform, query, reason };
  }
}

/** The hosts this client was seen ranking against: the only ones that can be a rival. */
async function loadRankedRivals(clientId: string): Promise<ReadonlySet<string>> {
  const rows = await getDb()
    .selectDistinct({ domain: schema.competitorSnapshots.competitorDomain })
    .from(schema.competitorSnapshots)
    .where(eq(schema.competitorSnapshots.clientId, clientId));
  return bareHosts(rows.map((row) => row.domain));
}

// ─── Handler: Check Citations ────────────────────────────────────────────────

const CITATION_JOB = "aeo:check-citations";

/** Pause between two paid requests to the engine. */
const REQUEST_SPACING_MS = 3000;

async function checkCitations(job: Job): Promise<void> {
  await runCitationCheck(job);
}

export async function runCitationCheck(job: Job): Promise<CitationCheckOutcome> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return { status: "skipped", reason: "no_client" };

  const port = getAnswerEnginePort(
    "perplexity",
    scheduledSpend("perplexity", job.data, CITATION_JOB),
  );
  if (!port.isConfigured()) {
    nothingToDo(logger, job, "no answer engine is configured (PERPLEXITY_API_KEY absent)");
    return { status: "not_configured", engine: "perplexity", key: "PERPLEXITY_API_KEY" };
  }

  // Everything a paid answer needs to be read against is settled before one is bought.
  const ownHosts = clientHosts(clientDomain, clientConfig);
  if (ownHosts.size === 0) {
    logger.warn({ clientId, clientDomain }, "Client has no usable host; citation check not run");
    return { status: "skipped", reason: "no_client_host" };
  }
  const plan = await loadContentPlan(artifactClientId(clientId, clientConfig));
  const querySet = citationQuerySet(clientConfig, plan?.contract);
  if (!querySet) {
    nothingToDo(logger, job, "no search term and no question to ask about the client");
    return { status: "skipped", reason: "no_queries" };
  }

  const db = getDb();
  const notifications = getNotificationService();
  const parties: CitationParties = {
    clientHosts: ownHosts,
    rankedRivals: await loadRankedRivals(clientId),
  };
  const queries = querySet.queries.map(({ query }) => query);
  const startedAt = new Date();

  logger.info(
    { clientDomain, queryCount: queries.length, basis: querySet.basis, querySet: querySet.digest },
    "Checking AI citations",
  );

  const observations: CitationObservation[] = [];

  for (const [index, query] of queries.entries()) {
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, REQUEST_SPACING_MS));
    const result = await checkAiCitation(port, query, parties);
    observations.push(result);

    // Store only what was observed: an unobserved check is not "not cited".
    if (result.status === "observed") {
      await db.insert(schema.aeoCitations).values({
        clientId,
        query,
        platform: result.platform,
        cited: result.cited,
        citedUrl: result.citedUrl,
        competitorCited: result.competitorCited,
      });
    }
  }

  // The results are already stored. Losing the evidence row must not fail the job:
  // a retry would pay for every answer again and store each result twice.
  try {
    const evidence = citationRunEvidence({
      engine: "perplexity",
      site: clientDomain,
      contentPlan: plan?.digest ?? null,
      querySet,
      observations,
      checkedAt: new Date(),
    });
    await recordCitationRun(clientId, evidence, startedAt);
  } catch (error: unknown) {
    logger.error(
      { clientId, error: error instanceof Error ? error.message : String(error) },
      "Citation run evidence not recorded",
    );
  }

  const totals = citationTotals(observations);
  const totalChecked = totals.observedCount;
  const citedCount = totals.citedCount;
  const citationRate = totalChecked > 0 ? ((citedCount / totalChecked) * 100).toFixed(1) : "0";

  logger.info(
    {
      clientDomain,
      citedCount,
      totalChecked,
      unobservedCount: totals.unobservedCount,
      citationRate: `${citationRate}%`,
    },
    "Citation check complete",
  );

  // Alert only on observed negatives: unobserved checks prove nothing.
  if (isZeroCitationResult(totals)) {
    await notifications.sendAlert({
      title: `Zero AI Citations: ${clientDomain}`,
      message: `Checked ${totalChecked} queries on Perplexity — none cited ${clientDomain}. FAQ optimization recommended.`,
      severity: "warning",
      clientDomain,
      module: "aeo-geo",
      data: { totalChecked, citedCount, queries: queries.slice(0, 5) },
    });
  }
  return { status: "checked", totalChecked, citedCount, unobservedCount: totals.unobservedCount };
}

// ─── Handler: Optimize FAQs ─────────────────────────────────────────────────

/** Most routes one monthly run writes FAQs for (one strategic call each). */
const FAQ_OPTIMIZATION_MAX_ROUTES = 3;

/** What the run did for one owning route. */
export interface FaqRouteOutcome {
  route_id: string;
  page_url: string;
  accepted: number;
  rejected: number;
  /** The proposal now waiting for the operator, or null when none was recorded. */
  proposal_id: string | null;
  /** The page already has a proposal no release has carried out: nothing was written. */
  already_proposed?: true;
}

/** What one FAQ optimization run did. */
export type FaqOptimizationOutcome =
  | { status: "skipped"; reason: "no_client" }
  /** No sealed PageContentContract for the client: no route owns any FAQ. */
  | { status: "no_content_plan" }
  /** No observed un-cited query, or none that a route with an FAQ section owns. */
  | { status: "nothing_owned"; unowned: string[] }
  | {
      status: "optimized";
      routes: FaqRouteOutcome[];
      unowned: string[];
    };

/**
 * The id build-intelligence artifacts are stored under. Website-Bot seals them
 * under its own `client_id`, kept at registration as `config.canonicalClientId`;
 * `clientId` on a job is SEO-Bot's database uuid. A client registered without a
 * canonical id falls back to the database id.
 */
function artifactClientId(clientId: string, clientConfig: unknown): string {
  const canonical = (clientConfig as { canonicalClientId?: unknown } | null | undefined)
    ?.canonicalClientId;
  return typeof canonical === "string" && canonical.trim() ? canonical.trim() : clientId;
}

/** The client's latest sealed PageContentContract: the route-owned content plan. */
async function loadContentPlan(
  clientId: string,
): Promise<{ contract: PageContentContractV1; digest: string | null } | undefined> {
  const table = schema.buildIntelligenceArtifacts;
  const rows = await getDb()
    .select()
    .from(table)
    .where(and(eq(table.clientId, clientId), eq(table.artifactType, "page_content_contract")))
    .orderBy(desc(table.producedAt))
    .limit(1);
  const row = rows[0] as { payload?: unknown; payloadDigest?: unknown } | undefined;
  const contract = row?.payload as PageContentContractV1 | undefined;
  if (!contract || !Array.isArray(contract.routes)) return undefined;
  return {
    contract,
    digest: typeof row?.payloadDigest === "string" ? row.payloadDigest : null,
  };
}

async function optimizeFaqs(job: Job): Promise<void> {
  await runFaqOptimization(job);
}

export async function runFaqOptimization(job: Job): Promise<FaqOptimizationOutcome> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return { status: "skipped", reason: "no_client" };

  const notifications = getNotificationService();

  const plan = await loadContentPlan(artifactClientId(clientId, clientConfig));
  if (!plan) {
    nothingToDo(logger, job, "no content plan from Website-Bot");
    return { status: "no_content_plan" };
  }

  // What the engine last showed for each query: a query cited since is no longer a gap.
  const platform = "perplexity";
  const observed = await latestObservations(clientId, platform, new Date());
  const uncitedQueries = observed.filter((c) => !c.cited).map((c) => c.query);
  const citedQueries = observed.filter((c) => c.cited).map((c) => c.query);
  const { assignments, unowned } = assignQueriesToRoutes(plan.contract, uncitedQueries);

  logger.info(
    {
      clientDomain,
      uncitedCount: uncitedQueries.length,
      citedCount: citedQueries.length,
      ownedRoutes: assignments.map((assignment) => assignment.route.route_id),
      unowned,
    },
    "Optimizing FAQs on their owning routes",
  );
  if (assignments.length === 0) {
    nothingToDo(logger, job, "no page of the client owns a question it was not cited for");
    return { status: "nothing_owned", unowned };
  }

  const results: FaqRouteOutcome[] = [];
  const alreadyProposed = (page_url: string, route_id: string): FaqRouteOutcome => ({
    route_id,
    page_url,
    accepted: 0,
    rejected: 0,
    proposal_id: null,
    already_proposed: true,
  });
  const openPages = await openFaqProposalPages(clientId);
  // A page that waits for its release costs no call, and takes no other page's turn.
  const waiting = assignments.filter(({ route }) =>
    openPages.has(normalizePageKey(route.path) ?? route.path),
  );
  for (const { route } of waiting) {
    results.push(alreadyProposed(faqDestination(clientDomain, route), route.route_id));
  }
  const open = assignments.filter((assignment) => !waiting.includes(assignment));
  for (const { route, queries } of open.slice(0, FAQ_OPTIMIZATION_MAX_ROUTES)) {
    // Strategic LLM, monthly only, from this route's verified facts.
    const reply = await generateText(
      "aeo-content",
      FAQ_OPTIMIZATION_SYSTEM_PROMPT,
      faqOptimizationUserPrompt({
        clientDomain,
        route,
        uncitedQueries: queries,
        citedQueries,
      }),
      { clientId, module: "aeo-geo", purpose: `faq-optimization:${route.route_id}` },
    );
    const { accepted, rejected } = acceptFaqDrafts(parseFaqReply(reply), route);
    const pageUrl = faqDestination(clientDomain, route);
    if (rejected.length > 0) {
      logger.warn({ clientDomain, routeId: route.route_id, rejected }, "FAQ drafts rejected");
    }
    const { included } = proposedFaqText(accepted);
    const outcome: FaqRouteOutcome = {
      route_id: route.route_id,
      page_url: pageUrl,
      accepted: included.length,
      rejected: rejected.length + accepted.length - included.length,
      proposal_id: null,
    };
    if (included.length === 0) {
      results.push(outcome);
      continue;
    }

    const proposalId = await recordFaqProposal({
      clientId,
      routeId: route.route_id,
      pageUrl,
      platform,
      drafts: included,
      observations: observed.filter((c) => queries.includes(c.query)),
    });
    if (!proposalId) {
      results.push(alreadyProposed(pageUrl, route.route_id));
      continue;
    }
    results.push({ ...outcome, proposal_id: proposalId });

    await notifications.sendAlert({
      title: `FAQ proposal waiting: ${clientDomain}${route.path}`,
      message: `Wrote ${included.length} FAQ entries for ${pageUrl} from its verified facts. The proposal waits for your approval; the site changes only when a Website-Bot release ships it.`,
      severity: "info",
      clientDomain,
      module: "aeo-geo",
      data: { routeId: route.route_id, pageUrl, faqCount: included.length, rejected, proposalId },
    });
  }

  logger.info({ clientDomain, results, unowned }, "FAQ optimization complete");
  return { status: "optimized", routes: results, unowned };
}

// ─── Register Handlers ───────────────────────────────────────────────────────

export function registerAeoHandlers(scheduler: Scheduler): void {
  scheduler.registerHandler(CITATION_JOB, checkCitations);
  scheduler.registerHandler("aeo:optimize-faqs", optimizeFaqs);
  registerDiscoverabilityAeoHandlers(scheduler);
  logger.info("AEO/GEO handlers registered");
}
