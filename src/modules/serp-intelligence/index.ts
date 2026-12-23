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
import { and, desc, eq } from "drizzle-orm";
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
import { loadKeywordAttempts, recordKeywordAttempts } from "./keyword-attempts.js";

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
 * The keywords competitor analysis covers: every critical and high one. A client
 * that has none (a site handoff registers every keyword as medium) gets the first
 * `unranked` keywords in existing order: SERP_UNRANKED_COMPETITOR_KEYWORDS, which
 * is 0, off, unless the operator opts in to the extra paid calls.
 */
export function competitorAnalysisKeywords(
  keywords: TargetKeyword[],
  unranked: number,
): TargetKeyword[] {
  const ranked = keywords.filter((k) => k.priority === "critical" || k.priority === "high");
  return ranked.length > 0 ? ranked : keywords.slice(0, unranked);
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface KeywordRun {
  readonly keywords: TargetKeyword[];
  /** Remember which keywords this run got through. */
  readonly recordAttempts: (attempted: readonly string[]) => Promise<void>;
}

/**
 * The keywords of one run, at most SERP_MAX_KEYWORDS_PER_RUN. Over the cap, runs
 * rotate by last attempt; at or under it, nothing is read or recorded.
 */
async function keywordsForRun(
  clientId: string,
  jobName: string,
  keywords: TargetKeyword[],
): Promise<KeywordRun> {
  const cap = getConfig().SERP_MAX_KEYWORDS_PER_RUN;
  if (!overKeywordCap(keywords, cap)) return { keywords, recordAttempts: async () => undefined };
  const previous = await loadKeywordAttempts(clientId, jobName);
  const known = keywords.map((k) => k.keyword);
  return {
    keywords: capScheduledKeywords(
      keywords,
      cap,
      { clientId, jobName, setting: "SERP_MAX_KEYWORDS_PER_RUN" },
      previous.lastAttempt,
    ),
    // Logged, never thrown: a spend refusal may be on its way out of the job.
    recordAttempts: (attempted) =>
      recordKeywordAttempts({ clientId, jobName, previous, attempted, known }).catch(
        (error: unknown) =>
          logger.error({ clientId, jobName, error: errorText(error) }, "Attempts not recorded"),
      ),
  };
}

/**
 * Do `work` for each keyword. One that fails is logged and passed over. A spend
 * refusal ends the job, and the keyword it hit does not count as attempted. A run
 * in which every keyword failed is a failed job, not a completed one.
 */
async function forEachKeyword(
  run: KeywordRun,
  labels: { done: string; failure: string },
  work: (keyword: TargetKeyword) => Promise<void>,
): Promise<void> {
  const total = run.keywords.length;
  const attempted: string[] = [];
  const failures: string[] = [];
  try {
    for (const kw of run.keywords) {
      try {
        await work(kw);
      } catch (error: unknown) {
        failOnSpendRefusal(error, `${attempted.length} of ${total} keywords ${labels.done}`);
        failures.push(errorText(error));
        logger.error({ keyword: kw.keyword, error: errorText(error) }, labels.failure);
      }
      attempted.push(kw.keyword);
    }
  } finally {
    await run.recordAttempts(attempted);
  }
  if (total > 0 && failures.length === total) {
    throw new Error(`${labels.failure} for all ${total} keywords. Last error: ${failures.at(-1)}`);
  }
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
  const run = await keywordsForRun(clientId, RANKINGS_JOB, clientConfig?.targetKeywords || []);

  logger.info({ clientDomain, keywordCount: run.keywords.length }, "Checking rankings");

  await forEachKeyword(
    run,
    { done: "checked", failure: "Failed to check ranking" },
    async ({ keyword }) => {
      const result = await client.getRankings(keyword, clientDomain);
      await recordSerpResult(clientId, clientDomain, keyword, result);

      // Rate limit: 1 request per 2 seconds
      await new Promise((resolve) => setTimeout(resolve, 2000));
    },
  );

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
    logger.error({ keyword, error: errorText(error) }, "Storing the paid SERP result failed");
  }
}

type BacklinkFigures = Omit<
  Awaited<ReturnType<DataForSeoClient["getBacklinkProfile"]>>,
  "observed"
>;

/** The provider's own status for a failed call, or the error's name when it has none. */
function providerStatus(error: unknown): string {
  const e = error as { status?: unknown; providerStatus?: unknown; httpStatus?: unknown };
  if (typeof e?.status === "number") return `status ${e.status}`;
  if (typeof e?.providerStatus === "number") return `status ${e.providerStatus}`;
  if (typeof e?.httpStatus === "number") return `HTTP ${e.httpStatus}`;
  return error instanceof Error ? error.name : "unknown error";
}

/**
 * Backlink lookups of one run. A lookup that failed, or that answered without
 * figures, is unknown (null), so the rest of the keyword's paid evidence is still
 * scored. A spend refusal is passed on.
 */
class BacklinkLookups {
  private lookups = 0;
  private readonly unknown: string[] = [];

  constructor(private readonly client: DataForSeoClient) {}

  async figures(domain: string): Promise<BacklinkFigures | null> {
    let reason: string;
    try {
      const { observed, ...figures } = await this.client.getBacklinkProfile(domain);
      this.lookups++;
      if (observed) return figures;
      reason = "empty answer";
    } catch (error: unknown) {
      if (isSpendRefusal(error)) throw error;
      this.lookups++;
      reason = providerStatus(error);
    }
    this.unknown.push(reason);
    return null;
  }

  /** One warning per run, and an operator alert when no lookup gave any figures. */
  async report(clientId: string, clientDomain: string): Promise<void> {
    const count = this.unknown.length;
    if (count === 0) return;
    const reasons = [...new Set(this.unknown)].sort((a, b) => a.localeCompare(b));
    logger.warn(
      { clientId, lookups: this.lookups, withoutData: count, reasons },
      "Backlink lookups gave no data: those gap scores leave backlinks out",
    );
    if (count < this.lookups) return;
    await getNotificationService().sendAlert({
      title: `No backlink data: ${clientDomain}`,
      message:
        `None of the ${count} backlink lookups of the competitor analysis gave data ` +
        `(DataForSEO: ${reasons.join(", ")}). Its gap scores leave backlinks out. ` +
        "Check that the DataForSEO account has the Backlinks subscription.",
      severity: "warning",
      clientDomain,
      module: "serp-intelligence",
      data: { lookups: this.lookups, reasons },
    });
  }
}

/** Score the gap between the client and its top competitor for one keyword. */
async function storeCompetitorGap(
  client: { id: string; domain: string },
  keyword: string,
  serp: SerpResult,
  dataForSeo: DataForSeoClient,
  backlinks: BacklinkLookups,
): Promise<void> {
  const topCompetitor = serp.competitors[0];

  // Get content metrics for both pages (zero tokens - pure API)
  const [clientContent, competitorContent] = await Promise.all([
    serp.url ? dataForSeo.getPageContent(serp.url) : null,
    dataForSeo.getPageContent(topCompetitor.url),
  ]);

  // Get backlink profiles (zero tokens - pure API)
  const [clientBacklinks, competitorBacklinks] = await Promise.all([
    backlinks.figures(client.domain),
    backlinks.figures(topCompetitor.domain),
  ]);

  // Score gaps across 6 dimensions (FAST LLM - cheap classification)
  const gapData = {
    keyword,
    client: { position: serp.position, content: clientContent, backlinks: clientBacklinks },
    competitor: {
      position: topCompetitor.position,
      content: competitorContent,
      backlinks: competitorBacklinks,
      domain: topCompetitor.domain,
    },
  };

  const scored = await extractJson<GapDimension[]>(
    "serp-analysis",
    `Score the competitive gap between client and competitor across these 6 dimensions.
Return a JSON array of objects with: dimension, clientScore (0-100), competitorScore (0-100), delta, details.

Dimensions: content_depth, schema, backlinks, speed, freshness, serp_features

Data:
${JSON.stringify(gapData, null, 2)}

Score based on: content_depth (word count, headings, images), schema (structured data presence),
backlinks (referring domains, DR), speed (assume equal if no data), freshness (recent update signals),
serp_features (featured snippets, PAA, etc.)

"backlinks": null means the value is unknown. It does not mean zero backlinks: never score it as zero,
and leave the backlinks dimension out when either side is null.`,
    { clientId: client.id, module: "serp-intelligence", purpose: `gap-analysis:${keyword}` },
  );
  // Not left to the model: an unknown side has no score to compare.
  const known = clientBacklinks !== null && competitorBacklinks !== null;
  const gaps =
    known || !Array.isArray(scored) ? scored : scored.filter((g) => g?.dimension !== "backlinks");

  // Store gap analysis
  await getDb().insert(schema.gapAnalyses).values({
    clientId: client.id,
    keyword,
    clientUrl: serp.url,
    competitorUrl: topCompetitor.url,
    gaps,
    status: "pending",
  });
}

async function analyzeCompetitors(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return;

  const targetKeywords: TargetKeyword[] = clientConfig?.targetKeywords || [];
  const selected = competitorAnalysisKeywords(
    targetKeywords,
    getConfig().SERP_UNRANKED_COMPETITOR_KEYWORDS,
  );
  if (targetKeywords.length > 0 && selected.length === 0) {
    logger.info(
      { clientId, clientDomain, setting: "SERP_UNRANKED_COMPETITOR_KEYWORDS" },
      "Competitor analysis is off for this client: it has no critical or high keyword. " +
        "Set SERP_UNRANKED_COMPETITOR_KEYWORDS (1-3) to analyse its first keywords",
    );
  }

  const dataForSeo = scheduledDataForSeo(job.data, COMPETITOR_JOB);
  const backlinks = new BacklinkLookups(dataForSeo);
  const run = await keywordsForRun(clientId, COMPETITOR_JOB, selected);

  logger.info({ clientDomain, keywordCount: run.keywords.length }, "Analyzing competitors");

  try {
    await forEachKeyword(
      run,
      { done: "analysed", failure: "Competitor analysis failed" },
      async ({ keyword }) => {
        // Get current SERP state
        const serp = await dataForSeo.getRankings(keyword, clientDomain);
        if (!serp.competitors.length) return;
        try {
          const client = { id: clientId, domain: clientDomain };
          await storeCompetitorGap(client, keyword, serp, dataForSeo, backlinks);
        } catch (error: unknown) {
          if (isSpendRefusal(error)) await keepPaidSerp(clientId, clientDomain, keyword, serp);
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      },
    );
  } finally {
    await backlinks.report(clientId, clientDomain);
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
