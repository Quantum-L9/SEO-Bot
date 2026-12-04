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
 * - FAQ content optimization for AI citation (40-60 word extractable blocks)
 * - FAQPage schema markup generation and injection
 * - Conversational query targeting
 * - Statistical density scoring (19+ data points = 5.4x citations)
 * - Self-query feedback loop (checks if AI platforms cite the client)
 * - Monthly freshness updates
 *
 * Token Budget:
 * - checkCitations: ~500 fast tokens (classification only)
 * - optimizeFaqs: ~6000 strategic tokens (monthly content generation)
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { Job } from "bullmq";
import { desc, eq } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import type { Scheduler } from "../../core/scheduler.js";
import { extractJson, generateText } from "../../llm/module-calls.js";
import { getNotificationService } from "../../services/notifications.js";
import { getAnswerEnginePort } from "./answer-engine-port.js";
import { registerDiscoverabilityAeoHandlers } from "./discoverability-citations.js";

/**
 * What one citation-check run did. `not_configured` is the typed result when
 * the answer engine's key is absent (ADR-0018, campaign 8 Q4): no query is
 * sent, no "not cited" row is stored, and no zero-citation alert is raised,
 * because nothing was measured.
 */
export type CitationCheckOutcome =
  | { status: "checked"; totalChecked: number; citedCount: number }
  | { status: "not_configured"; engine: "perplexity"; key: "PERPLEXITY_API_KEY" }
  | { status: "skipped"; reason: "no_client" };

const logger = createModuleLogger("aeo-geo");

// ─── AEO Citation Architecture Constants ────────────────────────────────────

const _AEO_RULES = {
  answerBlockLength: { min: 40, max: 60 }, // words per extractable answer
  statisticalDensityTarget: 19, // data points per page for max citations
  freshnessIntervalDays: 30, // update FAQ content monthly
  schemaTypes: ["FAQPage", "HowTo", "QAPage"],
};

// ─── Self-Query: Check if AI Platforms Cite the Client ───────────────────────

interface CitationCheckResult {
  platform: string;
  query: string;
  cited: boolean;
  citedUrl: string | null;
  competitorCited: string | null;
  response: string;
}

async function checkAiCitation(
  query: string,
  clientDomain: string,
  platform: "perplexity" | "chatgpt_search",
): Promise<CitationCheckResult> {
  if (platform === "perplexity") {
    try {
      // Provider identity is legitimate here: the answer engine itself is the
      // measurement subject. The call is confined behind AnswerEngineObservationPort.
      const observation = await getAnswerEnginePort("perplexity").observe(query);

      const content = observation.content;
      const citations = observation.citations;

      const cited = citations.some((c: string) => c.includes(clientDomain.replace("www.", "")));
      const citedUrl =
        citations.find((c: string) => c.includes(clientDomain.replace("www.", ""))) || null;
      const competitorCited =
        citations.find((c: string) => !c.includes(clientDomain.replace("www.", ""))) || null;

      return { platform, query, cited, citedUrl, competitorCited, response: content.slice(0, 500) };
    } catch (error: unknown) {
      logger.error(
        { platform, query, error: error instanceof Error ? error.message : String(error) },
        "Citation check failed",
      );
      return { platform, query, cited: false, citedUrl: null, competitorCited: null, response: "" };
    }
  }

  // For platforms without direct API, use the fast LLM to simulate
  // (In production, you'd use the actual platform's API when available)
  return { platform, query, cited: false, citedUrl: null, competitorCited: null, response: "" };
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

  let citedCount = 0;
  let totalChecked = 0;

  for (const query of queries.slice(0, 10)) {
    // Check Perplexity
    const result = await checkAiCitation(query, clientDomain, "perplexity");
    totalChecked++;

    if (result.cited) citedCount++;

    // Store result
    await db.insert(schema.aeoCitations).values({
      clientId,
      query,
      platform: result.platform,
      cited: result.cited,
      citedUrl: result.citedUrl,
      competitorCited: result.competitorCited,
    });

    // Rate limit
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }

  const citationRate = totalChecked > 0 ? ((citedCount / totalChecked) * 100).toFixed(1) : "0";

  logger.info(
    { clientDomain, citedCount, totalChecked, citationRate: `${citationRate}%` },
    "Citation check complete",
  );

  // Alert if citation rate is low
  if (totalChecked >= 3 && citedCount === 0) {
    await notifications.sendAlert({
      title: `Zero AI Citations: ${clientDomain}`,
      message: `Checked ${totalChecked} queries across AI platforms — none cited ${clientDomain}. FAQ optimization recommended.`,
      severity: "warning",
      clientDomain,
      module: "aeo-geo",
      data: { totalChecked, citedCount, queries: queries.slice(0, 5) },
    });
  }
  return { status: "checked", totalChecked, citedCount };
}

// ─── Handler: Optimize FAQs ─────────────────────────────────────────────────

async function optimizeFaqs(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return;

  const db = getDb();
  const notifications = getNotificationService();

  // Get current citation data to identify gaps
  const recentCitations = await db
    .select()
    .from(schema.aeoCitations)
    .where(eq(schema.aeoCitations.clientId, clientId))
    .orderBy(desc(schema.aeoCitations.checkedAt))
    .limit(20);

  const uncitedQueries = recentCitations.filter((c) => !c.cited).map((c) => c.query);

  const citedQueries = recentCitations.filter((c) => c.cited).map((c) => c.query);

  logger.info(
    { clientDomain, uncitedCount: uncitedQueries.length, citedCount: citedQueries.length },
    "Optimizing FAQs",
  );

  // Generate optimized FAQ content (STRATEGIC LLM - monthly only)
  const faqContent = await generateText(
    "aeo-content",
    `You are an expert in Answer Engine Optimization (AEO). Generate FAQ content optimized for AI citation.

RULES:
1. Each answer MUST be 40-60 words (the extractable citation window)
2. Start each answer with a direct, definitive statement (no "Well..." or "It depends...")
3. Include at least 2 specific data points per answer (statistics, numbers, timeframes)
4. Use the exact phrasing of the question in the answer (for semantic matching)
5. End with a concrete, actionable takeaway
6. Include schema-ready structure (question/answer pairs)

STATISTICAL DENSITY: Target 19+ data points across all answers for maximum citation probability (5.4x improvement).

FORMAT: Return valid JSON array of objects: [{ "question": "...", "answer": "...", "schema_type": "FAQPage" }]`,
    `Domain: ${clientDomain}
Industry: ${clientConfig?.industry || "local service"}
City/State: ${clientConfig?.city || ""}, ${clientConfig?.state || ""}
Services: ${JSON.stringify(clientConfig?.services || [])}

Queries that are NOT being cited (need optimization):
${uncitedQueries
  .slice(0, 5)
  .map((q) => `- ${q}`)
  .join("\n")}

Queries that ARE being cited (maintain these patterns):
${citedQueries
  .slice(0, 3)
  .map((q) => `- ${q}`)
  .join("\n")}

Generate 5-8 optimized FAQ entries targeting the uncited queries:`,
    { clientId, module: "aeo-geo", purpose: "faq-optimization" },
  );

  // Parse and store
  let faqs: Array<{ question: string; answer: string; schema_type: string }>;
  try {
    faqs = JSON.parse(faqContent);
  } catch {
    logger.warn({ clientDomain }, "FAQ generation returned non-JSON — attempting extraction");
    faqs = [];
  }

  if (faqs.length > 0) {
    // Store optimized FAQs
    await db.insert(schema.faqOptimizations).values({
      clientId,
      pageUrl: `https://${clientDomain}/faq/`,
      questions: faqs,
      schemaInjected: false,
    });

    // Generate the FAQPage schema markup
    const schemaMarkup = {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: faqs.map((faq) => ({
        "@type": "Question",
        name: faq.question,
        acceptedAnswer: {
          "@type": "Answer",
          text: faq.answer,
        },
      })),
    };

    // Notify operator with the ready-to-inject schema
    await notifications.sendAlert({
      title: `FAQ Optimization Ready: ${clientDomain}`,
      message: `Generated ${faqs.length} optimized FAQ entries. Schema markup ready for injection.\n\nNext step: Deploy updated FAQ page with schema.`,
      severity: "info",
      clientDomain,
      module: "aeo-geo",
      data: {
        faqCount: faqs.length,
        schemaMarkup: `${JSON.stringify(schemaMarkup, null, 2).slice(0, 500)}...`,
        wordCounts: faqs.map((f) => ({
          q: f.question.slice(0, 50),
          words: f.answer.split(" ").length,
        })),
      },
    });

    logger.info({ clientDomain, faqCount: faqs.length }, "FAQ optimization complete");
  }
}

// ─── Register Handlers ───────────────────────────────────────────────────────

export function registerAeoHandlers(scheduler: Scheduler): void {
  scheduler.registerHandler("aeo:check-citations", checkCitations);
  scheduler.registerHandler("aeo:optimize-faqs", optimizeFaqs);
  registerDiscoverabilityAeoHandlers(scheduler);
  logger.info("AEO/GEO handlers registered");
}
