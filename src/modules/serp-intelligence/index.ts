/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Module 1: SERP Intelligence
 *
 * Capabilities:
 * - Daily rank tracking via DataForSEO (zero tokens)
 * - Competitor position monitoring (zero tokens)
 * - Automated gap analysis across 6 dimensions (fast LLM for scoring)
 * - Surpass plan generation (strategic LLM, used weekly)
 * - Circuit breaker: alerts if position drops >3 spots
 *
 * Token Budget:
 * - checkRankings: 0 tokens (pure API + DB)
 * - analyzeCompetitors: ~2000 fast tokens (scoring)
 * - generateSurpassPlan: ~8000 strategic tokens (weekly only)
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { Job } from "bullmq";
import { and, desc, eq, max } from "drizzle-orm";
import { getConfig } from "../../core/config.js";
import { getDb, schema } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import type { Scheduler } from "../../core/scheduler.js";
import { extractJson, generateText } from "../../llm/module-calls.js";
import type { DataForSeoClient } from "../../services/dataforseo.js";
import { getNotificationService } from "../../services/notifications.js";
import {
  capScheduledKeywords,
  failOnSpendRefusal,
  isSpendRefusal,
  overKeywordCap,
  scheduledDataForSeo,
} from "../../services/scheduled-dataforseo.js";
import type { GapDimension, SurpassAction, TargetKeyword } from "../../types/index.js";
import { registerDiscoverabilitySerpHandlers } from "./discoverability-monitor.js";

const logger = createModuleLogger("serp-intelligence");

// ─── DataForSEO Client ───────────────────────────────────────────────────────
// The single DataForSEO client now lives in src/services/dataforseo.ts (one
// implementation, reused by the build-time CompetitiveLandscape producer). The
// scheduled getRankings/getPageContent/getBacklinkProfile behavior is unchanged.
// Scheduled jobs build it through src/services/scheduled-dataforseo.ts, so every
// call is reserved on the spend ledger before it is sent.

const RANKINGS_JOB = "serp:check-rankings";
const COMPETITOR_JOB = "serp:competitor-analysis";

/**
 * Keywords analysed for a client that has no critical or high keyword (a site
 * handoff registers every keyword as medium). Three, because the weekly surpass
 * plan reads at most three pending gaps per client.
 */
export const UNRANKED_COMPETITOR_KEYWORDS = 3;

/**
 * The keywords competitor analysis covers: every critical and high one, or,
 * when there is none, the first UNRANKED_COMPETITOR_KEYWORDS in existing order.
 */
export function competitorAnalysisKeywords(keywords: TargetKeyword[]): TargetKeyword[] {
  const ranked = keywords.filter((k) => k.priority === "critical" || k.priority === "high");
  return ranked.length > 0 ? ranked : keywords.slice(0, UNRANKED_COMPETITOR_KEYWORDS);
}

/**
 * The keywords of one run, at most SERP_MAX_KEYWORDS_PER_RUN. Over the cap, the
 * rows the job itself wrote say when each keyword was last checked; under it,
 * nothing is read.
 */
async function keywordsForRun(
  clientId: string,
  jobName: typeof RANKINGS_JOB | typeof COMPETITOR_JOB,
  keywords: TargetKeyword[],
): Promise<TargetKeyword[]> {
  const cap = getConfig().SERP_MAX_KEYWORDS_PER_RUN;
  if (!overKeywordCap(keywords, cap)) return keywords;
  const db = getDb();
  const rows =
    jobName === RANKINGS_JOB
      ? await db
          .select({
            keyword: schema.serpRankings.keyword,
            at: max(schema.serpRankings.checkedAt),
          })
          .from(schema.serpRankings)
          .where(eq(schema.serpRankings.clientId, clientId))
          .groupBy(schema.serpRankings.keyword)
      : await db
          .select({ keyword: schema.gapAnalyses.keyword, at: max(schema.gapAnalyses.generatedAt) })
          .from(schema.gapAnalyses)
          .where(eq(schema.gapAnalyses.clientId, clientId))
          .groupBy(schema.gapAnalyses.keyword);
  const lastChecked = new Map<string, Date>();
  for (const row of rows) if (row.at) lastChecked.set(row.keyword, row.at);
  return capScheduledKeywords(
    keywords,
    cap,
    { clientId, jobName, setting: "SERP_MAX_KEYWORDS_PER_RUN" },
    lastChecked,
  );
}

type SerpResult = Awaited<ReturnType<DataForSeoClient["getRankings"]>>;

/**
 * Record one SERP result: the client's ranking, its top five competitors, and an
 * alert on a significant drop. The alert belongs to the write, because the next
 * check compares against the row stored here.
 */
async function recordSerpResult(
  clientId: string,
  clientDomain: string,
  keyword: string,
  result: SerpResult,
): Promise<void> {
  const db = getDb();
  const [previous] = await db
    .select()
    .from(schema.serpRankings)
    .where(
      and(eq(schema.serpRankings.clientId, clientId), eq(schema.serpRankings.keyword, keyword)),
    )
    .orderBy(desc(schema.serpRankings.checkedAt))
    .limit(1);
  const previousPosition = previous?.position || null;
  const positionChange =
    previousPosition && result.position ? previousPosition - result.position : 0;

  await db.insert(schema.serpRankings).values({
    clientId,
    keyword,
    position: result.position,
    previousPosition,
    url: result.url,
    serpFeatures: result.serpFeatures,
  });

  for (const comp of result.competitors.slice(0, 5)) {
    await db.insert(schema.competitorSnapshots).values({
      clientId,
      competitorDomain: comp.domain,
      keyword,
      position: comp.position,
      url: comp.url,
      title: comp.title,
      snippet: comp.snippet,
    });
  }

  // Circuit breaker: Alert on significant drop
  if (positionChange < -3 && previousPosition && previousPosition <= 10) {
    await getNotificationService().sendAlert({
      title: `Rank Drop: "${keyword}"`,
      message: `Position dropped from #${previousPosition} to #${result.position} (${positionChange} spots)`,
      severity: positionChange < -5 ? "critical" : "warning",
      clientDomain,
      module: "serp-intelligence",
      data: { keyword, previousPosition, currentPosition: result.position },
    });
  }
}

// ─── Handler: Check Rankings (ZERO TOKENS) ───────────────────────────────────

async function checkRankings(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return;

  const client = scheduledDataForSeo(job.data, RANKINGS_JOB);
  const keywords = await keywordsForRun(clientId, RANKINGS_JOB, clientConfig?.targetKeywords || []);

  logger.info({ clientDomain, keywordCount: keywords.length }, "Checking rankings");

  for (const [index, kw] of keywords.entries()) {
    try {
      const result = await client.getRankings(kw.keyword, clientDomain);

      await recordSerpResult(clientId, clientDomain, kw.keyword, result);

      // Rate limit: 1 request per 2 seconds
      await new Promise((resolve) => setTimeout(resolve, 2000));
    } catch (error: unknown) {
      failOnSpendRefusal(error, `${index} of ${keywords.length} keywords checked`);
      logger.error(
        { keyword: kw.keyword, error: error instanceof Error ? error.message : String(error) },
        "Failed to check ranking",
      );
    }
  }

  logger.info({ clientDomain }, "Rankings check complete");
}

// ─── Handler: Analyze Competitors (FAST LLM for scoring) ─────────────────────

/**
 * A refusal after the SERP call would lose a result already paid for, so store
 * it as a ranking. Page and backlink metrics bought for the same keyword have no
 * table of their own and are not kept. A failed write is logged, never thrown:
 * the refusal is what the job must report.
 */
async function keepPaidSerp(
  clientId: string,
  clientDomain: string,
  keyword: string,
  serp: SerpResult,
): Promise<void> {
  try {
    await recordSerpResult(clientId, clientDomain, keyword, serp);
  } catch (error: unknown) {
    logger.error(
      { keyword, error: error instanceof Error ? error.message : String(error) },
      "Storing the paid SERP result failed",
    );
  }
}

async function analyzeCompetitors(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return;

  const db = getDb();
  const dataForSeo = scheduledDataForSeo(job.data, COMPETITOR_JOB);
  const keywords = await keywordsForRun(
    clientId,
    COMPETITOR_JOB,
    competitorAnalysisKeywords(clientConfig?.targetKeywords || []),
  );

  logger.info({ clientDomain, keywordCount: keywords.length }, "Analyzing competitors");

  for (const [index, kw] of keywords.entries()) {
    let serp: SerpResult | undefined;
    try {
      // Get current SERP state
      serp = await dataForSeo.getRankings(kw.keyword, clientDomain);
      if (!serp.competitors.length) continue;

      const topCompetitor = serp.competitors[0];

      // Get content metrics for both pages (zero tokens - pure API)
      const [clientContent, competitorContent] = await Promise.all([
        serp.url ? dataForSeo.getPageContent(serp.url) : null,
        dataForSeo.getPageContent(topCompetitor.url),
      ]);

      // Get backlink profiles (zero tokens - pure API)
      const [clientBacklinks, competitorBacklinks] = await Promise.all([
        dataForSeo.getBacklinkProfile(clientDomain),
        dataForSeo.getBacklinkProfile(topCompetitor.domain),
      ]);

      // Score gaps across 6 dimensions (FAST LLM - cheap classification)
      const gapData = {
        keyword: kw.keyword,
        client: { position: serp.position, content: clientContent, backlinks: clientBacklinks },
        competitor: {
          position: topCompetitor.position,
          content: competitorContent,
          backlinks: competitorBacklinks,
          domain: topCompetitor.domain,
        },
      };

      const gaps = await extractJson<GapDimension[]>(
        "serp-analysis",
        `Score the competitive gap between client and competitor across these 6 dimensions.
Return a JSON array of objects with: dimension, clientScore (0-100), competitorScore (0-100), delta, details.

Dimensions: content_depth, schema, backlinks, speed, freshness, serp_features

Data:
${JSON.stringify(gapData, null, 2)}

Score based on: content_depth (word count, headings, images), schema (structured data presence),
backlinks (referring domains, DR), speed (assume equal if no data), freshness (recent update signals),
serp_features (featured snippets, PAA, etc.)`,
        { clientId, module: "serp-intelligence", purpose: `gap-analysis:${kw.keyword}` },
      );

      // Store gap analysis
      await db.insert(schema.gapAnalyses).values({
        clientId,
        keyword: kw.keyword,
        clientUrl: serp.url,
        competitorUrl: topCompetitor.url,
        gaps,
        status: "pending",
      });

      await new Promise((resolve) => setTimeout(resolve, 3000));
    } catch (error: unknown) {
      if (serp && isSpendRefusal(error))
        await keepPaidSerp(clientId, clientDomain, kw.keyword, serp);
      failOnSpendRefusal(error, `${index} of ${keywords.length} keywords analysed`);
      logger.error(
        { keyword: kw.keyword, error: error instanceof Error ? error.message : String(error) },
        "Competitor analysis failed",
      );
    }
  }
}

// ─── Handler: Generate Surpass Plan (STRATEGIC LLM - weekly) ─────────────────

async function generateSurpassPlan(job: Job): Promise<void> {
  const { clientId, clientDomain } = job.data;
  if (!clientId) return;

  const db = getDb();

  // Get latest gap analyses that need plans
  const pendingGaps = await db
    .select()
    .from(schema.gapAnalyses)
    .where(and(eq(schema.gapAnalyses.clientId, clientId), eq(schema.gapAnalyses.status, "pending")))
    .orderBy(desc(schema.gapAnalyses.generatedAt))
    .limit(3); // Only top 3 keywords per week

  if (!pendingGaps.length) {
    logger.info({ clientDomain }, "No pending gap analyses — skipping surpass plan");
    return;
  }

  logger.info({ clientDomain, gapCount: pendingGaps.length }, "Generating surpass plans");

  for (const gap of pendingGaps) {
    try {
      const planJson = await generateText(
        "serp-analysis",
        `You are an elite SEO strategist. Generate a specific, actionable surpass plan to outrank the competitor.
Each action must be concrete (not vague), have clear effort/impact scoring, and indicate whether the SEO Bot can execute it autonomously.
Return valid JSON: an array of objects with: priority (1-5), action (specific task), effort (low/medium/high), impact (low/medium/high), autonomous (boolean), status ("pending").
Maximum 5 actions. Prioritize high-impact, low-effort, autonomous actions first.`,
        `Client domain: ${clientDomain}
Keyword: ${gap.keyword}
Client URL: ${gap.clientUrl}
Competitor URL: ${gap.competitorUrl}
Gap Analysis:
${JSON.stringify(gap.gaps, null, 2)}

Generate the surpass plan:`,
        { clientId, module: "serp-intelligence", purpose: `surpass-plan:${gap.keyword}` },
      );

      let surpassPlan: SurpassAction[];
      try {
        surpassPlan = JSON.parse(planJson);
      } catch {
        // If LLM didn't return valid JSON, wrap it
        surpassPlan = [
          {
            priority: 1,
            action: planJson,
            effort: "medium",
            impact: "high",
            autonomous: false,
            status: "pending",
          },
        ];
      }

      // Update gap analysis with plan
      await db
        .update(schema.gapAnalyses)
        .set({ surpassPlan, status: "planned" })
        .where(eq(schema.gapAnalyses.id, gap.id));

      logger.info(
        { keyword: gap.keyword, actionCount: surpassPlan.length },
        "Surpass plan generated",
      );
    } catch (error: unknown) {
      logger.error(
        { keyword: gap.keyword, error: error instanceof Error ? error.message : String(error) },
        "Surpass plan generation failed",
      );
    }
  }
}

// ─── Handler: Weekly Report ──────────────────────────────────────────────────

async function generateWeeklyReport(job: Job): Promise<void> {
  const { clientId, clientDomain } = job.data;
  if (!clientId) return;

  const db = getDb();
  const notifications = getNotificationService();

  // Gather week's data

  const rankings = await db
    .select()
    .from(schema.serpRankings)
    .where(and(eq(schema.serpRankings.clientId, clientId)))
    .orderBy(desc(schema.serpRankings.checkedAt))
    .limit(50);

  const recentGaps = await db
    .select()
    .from(schema.gapAnalyses)
    .where(eq(schema.gapAnalyses.clientId, clientId))
    .orderBy(desc(schema.gapAnalyses.generatedAt))
    .limit(5);

  // Generate summary with fast LLM (cheap)
  const summaryContent = await generateText(
    "serp-analysis",
    "Generate a concise weekly SEO report summary in HTML format. Include key metrics, wins, and action items.",
    `Client: ${clientDomain}
Rankings data (latest): ${JSON.stringify(rankings.slice(0, 10).map((r) => ({ keyword: r.keyword, position: r.position, prev: r.previousPosition })))}
Gap analyses: ${recentGaps.length} pending
Generate a brief HTML report.`,
    { clientId, module: "serp-intelligence", purpose: "weekly-report-generation" },
  );
  const summary = { content: summaryContent };

  await notifications.sendWeeklyReport({
    clientDomain,
    summary: `Weekly SEO Report for ${clientDomain}`,
    htmlReport: summary.content,
  });

  logger.info({ clientDomain }, "Weekly report sent");
}

// ─── Register Handlers ───────────────────────────────────────────────────────

export function registerSerpHandlers(scheduler: Scheduler): void {
  scheduler.registerHandler(RANKINGS_JOB, checkRankings);
  scheduler.registerHandler(COMPETITOR_JOB, analyzeCompetitors);
  scheduler.registerHandler("serp:generate-surpass-plan", generateSurpassPlan);
  scheduler.registerHandler("reports:weekly-summary", generateWeeklyReport);
  registerDiscoverabilitySerpHandlers(scheduler);
  logger.info("SERP Intelligence handlers registered");
}
