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
 * - FAQPage schema markup generation for that route's URL
 * - Conversational query targeting
 * - Self-query feedback loop (checks if AI platforms cite the client); a check
 *   that could not observe the engine is "unobserved", never "not cited"
 * - Monthly freshness updates
 *
 * Token Budget:
 * - checkCitations: ~500 fast tokens (classification only)
 * - optimizeFaqs: ~6000 strategic tokens (monthly content generation)
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { PageContentContractV1 } from "@quantum-l9/bot-interop";
import type { Job } from "bullmq";
import { and, desc, eq } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import type { Scheduler } from "../../core/scheduler.js";
import { extractJson, generateText } from "../../llm/module-calls.js";
import { getNotificationService } from "../../services/notifications.js";
import { getAnswerEnginePort } from "./answer-engine-port.js";
import { registerDiscoverabilityAeoHandlers } from "./discoverability-citations.js";

// Route-owned FAQ optimization and citation classification (campaign 10).
import {
  acceptFaqDrafts,
  assignQueriesToRoutes,
  type CitationObservation,
  citationTotals,
  classifyCitations,
  FAQ_OPTIMIZATION_SYSTEM_PROMPT,
  faqDestination,
  faqOptimizationUserPrompt,
  isZeroCitationResult,
  parseFaqReply,
} from "./faq-ownership.js";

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
  | { status: "skipped"; reason: "no_client" };

const logger = createModuleLogger("aeo-geo");

// ─── Self-Query: Check if AI Platforms Cite the Client ───────────────────────

async function checkAiCitation(
  query: string,
  clientDomain: string,
  platform: "perplexity" | "chatgpt_search",
): Promise<CitationObservation> {
  if (platform !== "perplexity") {
    // No observation API for this platform: nothing was measured.
    return { status: "unobserved", platform, query, reason: "no observation API for platform" };
  }
  try {
    // Provider identity is legitimate here: the answer engine itself is the
    // measurement subject. The call is confined behind AnswerEngineObservationPort.
    const observation = await getAnswerEnginePort("perplexity").observe(query);
    return classifyCitations(platform, query, clientDomain, observation);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.error({ platform, query, error: reason }, "Citation check failed; result unobserved");
    // A failed check is not a negative result: it is never stored as "not cited".
    return { status: "unobserved", platform, query, reason };
  }
}

// ─── Handler: Check Citations ────────────────────────────────────────────────

async function checkCitations(job: Job): Promise<void> {
  await runCitationCheck(job);
}

export async function runCitationCheck(job: Job): Promise<CitationCheckOutcome> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return { status: "skipped", reason: "no_client" };

  if (!getAnswerEnginePort("perplexity").isConfigured()) {
    logger.info(
      { clientDomain, engine: "perplexity" },
      "Answer-engine observation not configured (PERPLEXITY_API_KEY absent); citation check not run",
    );
    return { status: "not_configured", engine: "perplexity", key: "PERPLEXITY_API_KEY" };
  }

  const db = getDb();
  const notifications = getNotificationService();

  // Get target queries from client config
  const targetQueries = clientConfig?.aeoQueries || [];

  // If no explicit queries, generate them from keywords (fast LLM)
  let queries = targetQueries;
  if (!queries.length && clientConfig?.targetKeywords?.length) {
    const keywordsStr = clientConfig.targetKeywords
      .slice(0, 5)
      .map((k: { keyword?: string }) => k.keyword)
      .join(", ");
    const generated = await extractJson<{ queries: string[] }>(
      "aeo-content",
      `Convert these SEO keywords into natural conversational questions that someone would ask an AI assistant.
Keywords: ${keywordsStr}
Industry: ${clientConfig.industry || "local service"}
City: ${clientConfig.city || ""}

Return JSON: { "queries": ["question 1", "question 2", ...] }
Generate 3-5 questions.`,
      { clientId, module: "aeo-geo", purpose: "generate-aeo-queries" },
    );
    queries = generated.queries || [];
  }

  logger.info({ clientDomain, queryCount: queries.length }, "Checking AI citations");

  const observations: CitationObservation[] = [];

  for (const query of queries.slice(0, 10)) {
    // Check Perplexity
    const result = await checkAiCitation(query, clientDomain, "perplexity");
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

    // Rate limit
    await new Promise((resolve) => setTimeout(resolve, 3000));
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
      message: `Checked ${totalChecked} queries across AI platforms — none cited ${clientDomain}. FAQ optimization recommended.`,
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

/** What one FAQ optimization run did. */
export type FaqOptimizationOutcome =
  | { status: "skipped"; reason: "no_client" }
  /** No sealed PageContentContract for the client: no route owns any FAQ. */
  | { status: "no_content_plan" }
  /** No observed un-cited query, or none that a route with an FAQ section owns. */
  | { status: "nothing_owned"; unowned: string[] }
  | {
      status: "optimized";
      routes: Array<{ route_id: string; page_url: string; accepted: number; rejected: number }>;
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
async function loadContentPlan(clientId: string): Promise<PageContentContractV1 | undefined> {
  const table = schema.buildIntelligenceArtifacts;
  const rows = await getDb()
    .select()
    .from(table)
    .where(and(eq(table.clientId, clientId), eq(table.artifactType, "page_content_contract")))
    .orderBy(desc(table.producedAt))
    .limit(1);
  const payload = (rows[0] as { payload?: unknown } | undefined)?.payload as
    | PageContentContractV1
    | undefined;
  return Array.isArray(payload?.routes) ? payload : undefined;
}

async function optimizeFaqs(job: Job): Promise<void> {
  await runFaqOptimization(job);
}

export async function runFaqOptimization(job: Job): Promise<FaqOptimizationOutcome> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return { status: "skipped", reason: "no_client" };

  const db = getDb();
  const notifications = getNotificationService();

  const plan = await loadContentPlan(artifactClientId(clientId, clientConfig));
  if (!plan) {
    logger.info({ clientDomain }, "No content plan for the client; FAQ optimization not run");
    return { status: "no_content_plan" };
  }

  // Observed citation results only: rows are written for observed checks.
  const recentCitations = (
    await db
      .select()
      .from(schema.aeoCitations)
      .where(eq(schema.aeoCitations.clientId, clientId))
      .orderBy(desc(schema.aeoCitations.checkedAt))
      .limit(20)
  ).filter((row) => typeof (row as { query?: unknown }).query === "string");

  const uncitedQueries = [...new Set(recentCitations.filter((c) => !c.cited).map((c) => c.query))];
  const citedQueries = [...new Set(recentCitations.filter((c) => c.cited).map((c) => c.query))];
  const { assignments, unowned } = assignQueriesToRoutes(plan, uncitedQueries);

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
  if (assignments.length === 0) return { status: "nothing_owned", unowned };

  const results: Extract<FaqOptimizationOutcome, { status: "optimized" }>["routes"] = [];
  for (const { route, queries } of assignments.slice(0, FAQ_OPTIMIZATION_MAX_ROUTES)) {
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
    const { accepted, rejected } = acceptFaqDrafts(parseFaqReply(reply), route.business_facts);
    const pageUrl = faqDestination(clientDomain, route);
    results.push({
      route_id: route.route_id,
      page_url: pageUrl,
      accepted: accepted.length,
      rejected: rejected.length,
    });
    if (rejected.length > 0) {
      logger.warn({ clientDomain, routeId: route.route_id, rejected }, "FAQ drafts rejected");
    }
    if (accepted.length === 0) continue;

    await db.insert(schema.faqOptimizations).values({
      clientId,
      pageUrl,
      questions: accepted.map((faq) => ({
        ...faq,
        route_id: route.route_id,
        provenance: { kind: "uncited_query", queries },
      })),
      schemaInjected: false,
    });

    const schemaMarkup = {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: accepted.map((faq) => ({
        "@type": "Question",
        name: faq.question,
        acceptedAnswer: { "@type": "Answer", text: faq.answer },
      })),
    };

    await notifications.sendAlert({
      title: `FAQ Optimization Ready: ${clientDomain}${route.path}`,
      message: `Generated ${accepted.length} FAQ entries for ${pageUrl} from its verified facts. Schema markup ready for injection.`,
      severity: "info",
      clientDomain,
      module: "aeo-geo",
      data: {
        routeId: route.route_id,
        pageUrl,
        faqCount: accepted.length,
        rejected,
        schemaMarkup: `${JSON.stringify(schemaMarkup, null, 2).slice(0, 500)}...`,
      },
    });
  }

  logger.info({ clientDomain, results, unowned }, "FAQ optimization complete");
  return { status: "optimized", routes: results, unowned };
}

// ─── Register Handlers ───────────────────────────────────────────────────────

export function registerAeoHandlers(scheduler: Scheduler): void {
  scheduler.registerHandler("aeo:check-citations", checkCitations);
  scheduler.registerHandler("aeo:optimize-faqs", optimizeFaqs);
  registerDiscoverabilityAeoHandlers(scheduler);
  logger.info("AEO/GEO handlers registered");
}
