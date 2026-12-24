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

import { searchMarketKey } from "@quantum-l9/bot-interop";
import { type Job, UnrecoverableError } from "bullmq";
import { and, desc, eq } from "drizzle-orm";
import { getConfig } from "../../core/config.js";
import { getDb, schema } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import type { Scheduler } from "../../core/scheduler.js";
import { extractJson, generateText } from "../../llm/module-calls.js";
import { type DataForSeoClient, DataForSeoTaskError } from "../../services/dataforseo.js";
import { getNotificationService } from "../../services/notifications.js";
import {
  capScheduledKeywords,
  failOnSpendRefusal,
  isSpendRefusal,
  overKeywordCap,
  rotateKeywords,
  scheduledDataForSeo,
} from "../../services/scheduled-dataforseo.js";
import {
  type ClientSearchMarkets,
  clientSearchMarkets,
  primaryMarketRows,
  rankingMarketKeySql,
  storedLocationName,
} from "../../services/search-markets.js";
import type { GapDimension, SurpassAction, TargetKeyword } from "../../types/index.js";
import { registerDiscoverabilitySerpHandlers } from "./discoverability-monitor.js";
import { loadKeywordAttempts, recordKeywordAttempts } from "./keyword-attempts.js";
import { type LocalClient, localClient, recordLocalVisibility } from "./local-visibility.js";
import { planRankingChecks, type RankingCheck } from "./ranking-checks.js";

const logger = createModuleLogger("serp-intelligence");

// ─── DataForSEO Client ───────────────────────────────────────────────────────
// The single DataForSEO client now lives in src/services/dataforseo.ts (one
// implementation, reused by the build-time CompetitiveLandscape producer). The
// scheduled getRankings/getPageContent/getBacklinkProfile behavior is unchanged.
// Scheduled jobs build it through src/services/scheduled-dataforseo.ts, so every
// call is reserved on the spend ledger before it is sent.

const RANKINGS_JOB = "serp:check-rankings";
/** Names the Maps rotation; the lookups run and are paid for inside RANKINGS_JOB. */
const MAPS_LOOKUPS = "serp:check-maps";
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

type ResolvedMarkets = Extract<ClientSearchMarkets, { status: "resolved" }>;

/**
 * The client's markets, or a failed job. Measuring somewhere else instead would
 * store positions of a place the client does not serve, and pay for them.
 */
function marketsOrFail(clientConfig: unknown): ResolvedMarkets {
  const markets = clientSearchMarkets(clientConfig);
  if (markets.status === "resolved") return markets;
  throw new UnrecoverableError(
    `SEARCH_MARKET_UNRESOLVED: ${markets.reason}. Nothing was checked: declare the client's geography`,
  );
}

interface KeywordRun {
  readonly checks: RankingCheck[];
  /** Remember which checks this run got through. */
  readonly recordAttempts: (attempted: readonly string[]) => Promise<void>;
}

/**
 * The checks of one run: at most SERP_MAX_KEYWORDS_PER_RUN, and never more than
 * the client has keywords. A client with further declared markets gives a share of
 * them to those (planRankingChecks). Runs that cannot cover everything rotate by
 * last attempt; otherwise nothing is read or recorded.
 */
async function checksForRun(
  clientId: string,
  jobName: string,
  keywords: TargetKeyword[],
  markets: ResolvedMarkets,
): Promise<KeywordRun> {
  const cap = getConfig().SERP_MAX_KEYWORDS_PER_RUN;
  const plan = planRankingChecks(keywords, markets, cap);
  if (plan.otherSlots === 0 && !overKeywordCap(keywords, cap))
    return { checks: plan.primary, recordAttempts: async () => undefined };
  const previous = await loadKeywordAttempts(clientId, jobName);
  const known = [...plan.primary, ...plan.others].map((c) => c.attemptKey);
  const context = { clientId, jobName, setting: "SERP_MAX_KEYWORDS_PER_RUN" };
  // Over the cap the dropped keywords are a warning. Under it, a share given to
  // other markets is the plan, not a loss, and is said once per run.
  const primary = overKeywordCap(keywords, cap)
    ? capScheduledKeywords(plan.primary, plan.primarySlots, context, previous.lastAttempt)
    : rotateKeywords(plan.primary, plan.primarySlots, previous.lastAttempt);
  const others = rotateKeywords(plan.others, plan.otherSlots, previous.lastAttempt);
  if (others.length > 0)
    logger.info(
      {
        clientId,
        jobName,
        primaryMarket: markets.primary.location_name,
        primaryChecks: primary.length,
        otherMarkets: markets.others.length,
        otherChecks: others.length,
        otherPairs: plan.others.length,
      },
      "Part of this run checks the client's other declared markets, in rotation",
    );
  return {
    checks: [...primary, ...others],
    // Logged, never thrown: a spend refusal may be on its way out of the job.
    recordAttempts: (attempted) =>
      recordKeywordAttempts({ clientId, jobName, previous, attempted, known }).catch(
        (error: unknown) =>
          logger.error({ clientId, jobName, error: errorText(error) }, "Attempts not recorded"),
      ),
  };
}

/**
 * Do `work` for each check. One that fails is logged and passed over. A spend
 * refusal ends the job, and the keyword it hit does not count as attempted. A run
 * in which every keyword failed is a failed job, not a completed one.
 */
async function forEachKeyword(
  run: KeywordRun,
  labels: { done: string; failure: string },
  work: (check: RankingCheck) => Promise<void>,
): Promise<void> {
  const total = run.checks.length;
  const attempted: string[] = [];
  const failures: string[] = [];
  try {
    for (const check of run.checks) {
      try {
        await work(check);
      } catch (error: unknown) {
        failOnSpendRefusal(error, `${attempted.length} of ${total} keywords ${labels.done}`);
        failures.push(errorText(error));
        logger.error(
          {
            keyword: check.keyword,
            location: check.market.location_name,
            error: errorText(error),
          },
          labels.failure,
        );
      }
      attempted.push(check.attemptKey);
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
 * check compares against the row stored here. Each row names the market it was
 * read in, and is compared with the last one of that market only.
 */
async function recordSerpResult(
  client: LocalClient,
  keyword: string,
  result: SerpResult,
  isPrimary: boolean,
): Promise<void> {
  const { clientId, domain: clientDomain } = client;
  const db = getDb();
  const { location_name: locationName, language_name: languageName, device } = result.market;
  const marketKey = searchMarketKey(result.market);
  const [previous] = await db
    .select()
    .from(schema.serpRankings)
    .where(
      and(
        eq(schema.serpRankings.clientId, clientId),
        eq(schema.serpRankings.keyword, keyword),
        eq(rankingMarketKeySql(), marketKey),
      ),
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
    device,
    marketKey,
    locationName,
    languageName,
    primaryMarket: isPrimary,
  });

  // On the same page and already paid for, but not an organic position.
  await recordLocalVisibility(client, {
    keyword,
    surface: "local_pack",
    market: result.market,
    primary: isPrimary,
    listings: result.localPack,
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
      marketKey,
      locationName,
    });
  }

  // Circuit breaker: Alert on significant drop
  if (positionChange < -3 && previousPosition && previousPosition <= 10) {
    await getNotificationService().sendAlert({
      title: `Rank Drop: "${keyword}"`,
      message: `Position dropped from #${previousPosition} to #${result.position} (${positionChange} spots) in ${locationName}`,
      severity: positionChange < -5 ? "critical" : "warning",
      clientDomain,
      module: "serp-intelligence",
      data: { keyword, previousPosition, currentPosition: result.position, location: locationName },
    });
  }
}

// ─── Handler: Check Rankings (ZERO TOKENS) ───────────────────────────────────

async function checkRankings(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return;

  const keywords: TargetKeyword[] = clientConfig?.targetKeywords || [];
  if (keywords.length === 0) return;
  const markets = marketsOrFail(clientConfig);
  const client = scheduledDataForSeo(job.data, RANKINGS_JOB);
  const business = await localClient(clientId, clientDomain);
  const run = await checksForRun(clientId, RANKINGS_JOB, keywords, markets);

  logger.info(
    {
      clientDomain,
      checks: run.checks.length,
      primaryMarket: markets.primary.location_name,
      marketBasis: markets.basis,
    },
    "Checking rankings",
  );

  await forEachKeyword(
    run,
    { done: "checked", failure: "Failed to check ranking" },
    async ({ keyword, market, primary }) => {
      const result = await client.getRankings(keyword, clientDomain, market);
      await recordSerpResult(business, keyword, result, primary);

      // Rate limit: 1 request per 2 seconds
      await new Promise((resolve) => setTimeout(resolve, 2000));
    },
  );

  await checkMaps(client, business, keywords, markets);

  logger.info({ clientDomain }, "Rankings check complete");
}

/**
 * Google Maps for a few keywords in the primary market. Off unless
 * SERP_MAPS_KEYWORDS_PER_RUN is set: it is a further paid search per keyword. A
 * whole country has no map position worth the price, so a national client is
 * passed over. A failure is logged and never fails the job: that would buy the
 * rankings above again. A spend refusal ends it, as everywhere.
 */
async function checkMaps(
  client: DataForSeoClient,
  business: LocalClient,
  keywords: TargetKeyword[],
  markets: ResolvedMarkets,
): Promise<void> {
  const max = getConfig().SERP_MAPS_KEYWORDS_PER_RUN;
  if (max === 0 || !markets.primary.location_name.includes(",")) return;
  const { clientId } = business;
  const plan = planRankingChecks(keywords, { ...markets, others: [] }, keywords.length);
  const previous = await loadKeywordAttempts(clientId, MAPS_LOOKUPS);
  const checks = rotateKeywords(plan.primary, max, previous.lastAttempt);
  const attempted: string[] = [];
  try {
    for (const { keyword, market, attemptKey } of checks) {
      try {
        const listings = await client.getMapsListings(keyword, market);
        await recordLocalVisibility(business, {
          keyword,
          surface: "maps",
          market,
          primary: true,
          listings,
        });
      } catch (error: unknown) {
        failOnSpendRefusal(error, `${attempted.length} of ${checks.length} keywords mapped`);
        logger.error({ clientId, keyword, error: errorText(error) }, "Maps lookup failed");
      }
      attempted.push(attemptKey);
    }
  } finally {
    await recordKeywordAttempts({
      clientId,
      jobName: MAPS_LOOKUPS,
      previous,
      attempted,
      known: plan.primary.map((c) => c.attemptKey),
    }).catch((error: unknown) =>
      logger.error({ clientId, error: errorText(error) }, "Maps attempts not recorded"),
    );
  }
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
    await recordSerpResult(await localClient(clientId, clientDomain), keyword, serp, true);
  } catch (error: unknown) {
    logger.error({ keyword, error: errorText(error) }, "Storing the paid SERP result failed");
  }
}

type BacklinkFigures = Omit<
  Awaited<ReturnType<DataForSeoClient["getBacklinkProfile"]>>,
  "observed"
>;

/**
 * Backlink lookups of one run. A lookup whose task failed, or that answered
 * without figures, is unknown (null), so the rest of the keyword's paid evidence is
 * still scored. Every other failure (transport, account, spend refusal) is passed
 * on and ends the keyword before any LLM call is bought for it.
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
      if (!(error instanceof DataForSeoTaskError)) throw error;
      this.lookups++;
      reason = `status ${error.status ?? "unknown"}`;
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
  await getDb()
    .insert(schema.gapAnalyses)
    .values({
      clientId: client.id,
      keyword,
      clientUrl: serp.url,
      competitorUrl: topCompetitor.url,
      gaps,
      status: "pending",
      marketKey: searchMarketKey(serp.market),
      locationName: serp.market.location_name,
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

  if (selected.length === 0) return;

  // The primary market only: a gap costs a SERP, two pages and two backlink
  // profiles. The competitors of the other markets are recorded by the rank checks.
  const markets = marketsOrFail(clientConfig);
  const dataForSeo = scheduledDataForSeo(job.data, COMPETITOR_JOB);
  const backlinks = new BacklinkLookups(dataForSeo);
  const run = await checksForRun(clientId, COMPETITOR_JOB, selected, { ...markets, others: [] });

  logger.info(
    { clientDomain, keywordCount: run.checks.length, market: markets.primary.location_name },
    "Analyzing competitors",
  );

  try {
    await forEachKeyword(
      run,
      { done: "analysed", failure: "Competitor analysis failed" },
      async ({ keyword, market }) => {
        // Get current SERP state
        const serp = await dataForSeo.getRankings(keyword, clientDomain, market);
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
Search location: ${storedLocationName(gap)}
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
    .limit(200);
  const latest = primaryMarketRows(rankings).slice(0, 10);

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
Search location of the rankings: ${latest[0] ? storedLocationName(latest[0]) : "none measured"}
Rankings data (latest): ${JSON.stringify(latest.map((r) => ({ keyword: r.keyword, position: r.position, prev: r.previousPosition })))}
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
