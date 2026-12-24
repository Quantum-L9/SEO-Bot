/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Module 5: PostHog Behavior Intelligence
 *
 * The GOLD flow:
 * [Visitor hits Astro site]
 *   → [PostHog JS captures: page view, time on page, scroll %, clicks, nav path]
 *   → [PostHog instance stores events]
 *   → [SEO Bot queries PostHog API daily]
 *   → [Bot learns engagement patterns]
 *   → [Bot acts on insights]
 *
 * Capabilities:
 * - Daily engagement data pull from PostHog (zero tokens)
 * - Page performance scoring (time on page × scroll depth)
 * - Navigation flow analysis (where do visitors go after landing?)
 * - Conversion path identification (most common path to form submission)
 * - Dead-end detection (pages with high exit rates)
 * - Cross-portfolio benchmarking (compare across all clients)
 * - Weekly insights generation (strategic LLM, Friday only)
 *
 * Token Budget:
 * - pullEngagementData: 0 tokens (pure API + DB)
 * - generateInsights: ~4000 strategic tokens (weekly only)
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import axios from "axios";
import type { Job } from "bullmq";
import { and, desc, eq, gte } from "drizzle-orm";
import { getConfig } from "../../core/config.js";
import { getDb, schema } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import type { Scheduler } from "../../core/scheduler.js";
import { generateText } from "../../llm/module-calls.js";
import { getNotificationService } from "../../services/notifications.js";
import { type AnalyticsScope, queryUrl, resolveAnalyticsScope } from "./analytics-scope.js";
import {
  type HogQlQuery,
  landingPagesQuery,
  measured,
  measuredRate,
  pageMetricsQuery,
  pageSessionsQuery,
} from "./engagement-queries.js";
import { measuredScrollPercent, scrollFraction } from "./scroll-depth.js";

const logger = createModuleLogger("behavior-intelligence");

// ─── PostHog Query Client ────────────────────────────────────────────────────

class PostHogClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
  }

  /** Rows of a query, or none when it failed: the caller stores nothing it did not read. */
  async query(projectId: string, { sql, values }: HogQlQuery): Promise<unknown[][]> {
    try {
      const response = await axios.post(
        queryUrl(this.baseUrl, projectId),
        {
          query: { kind: "HogQLQuery", query: sql, values },
        },
        {
          headers: { Authorization: `Bearer ${this.apiKey}` },
          timeout: 30000,
        },
      );

      const results: unknown = response.data?.results;
      return Array.isArray(results) ? results.filter(Array.isArray) : [];
    } catch (error: unknown) {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        "PostHog query failed",
      );
      return [];
    }
  }

  async getInsight(
    projectId: string,
    insightType: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    try {
      const response = await axios.post(
        `${this.baseUrl}/api/projects/${projectId}/insights/trend`,
        {
          insight: insightType,
          ...params,
        },
        {
          headers: { Authorization: `Bearer ${this.apiKey}` },
          timeout: 30000,
        },
      );

      return response.data;
    } catch (error: unknown) {
      logger.error(
        { insightType, error: error instanceof Error ? error.message : String(error) },
        "PostHog insight fetch failed",
      );
      return null;
    }
  }
}

// ─── Handler: Pull Engagement Data (ZERO TOKENS) ────────────────────────────

async function pullEngagementData(job: Job): Promise<void> {
  const { clientId, clientDomain } = job.data;
  if (!clientId) return;

  const db = getDb();
  const config = getConfig();

  // Get client's PostHog config
  const [client] = await db
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);

  // Decided on the key a query would use, not on the client having one of its own.
  const scope: AnalyticsScope = client
    ? await resolveAnalyticsScope(client, config.POSTHOG_PERSONAL_API_KEY)
    : { status: "unavailable", reason: "project_not_mapped" };
  if (scope.status !== "ok") {
    logger.debug({ clientDomain, reason: scope.reason }, "Behavior pull skipped");
    return;
  }
  const { projectId, hosts } = scope;
  const posthog = new PostHogClient(config.POSTHOG_API_URL, scope.queryKey);
  const today = new Date().toISOString().split("T")[0];

  logger.info({ clientDomain }, "Pulling engagement data from PostHog");

  const pages = await posthog.query(projectId, pageMetricsQuery(hosts));
  const sessions = byPage(await posthog.query(projectId, pageSessionsQuery(hosts)));
  const landings = byPage(await posthog.query(projectId, landingPagesQuery(hosts)));

  // ─── Store aggregated data ─────────────────────────────────────────────
  //
  // A page the session queries say nothing about has an unknown rate, not a rate
  // of 0: a stored 0 reads as "nobody ever leaves here".

  for (const [page, pageviews, uniqueVisitors, scroll] of pages) {
    if (typeof page !== "string") continue;
    const session = sessions.get(page);
    await db.insert(schema.pageEngagement).values({
      clientId,
      pagePath: page,
      avgTimeOnPage: measured(session?.[4]),
      avgScrollDepth: measuredScrollPercent(scroll),
      bounceRate: measuredRate(landings.get(page)?.[2]),
      exitRate: measuredRate(session?.[3]),
      uniqueVisitors: measured(uniqueVisitors) ?? 0,
      totalPageviews: measured(pageviews) ?? 0,
      period: today,
    });
  }

  logger.info({ clientDomain, pagesTracked: pages.length }, "Engagement data stored");
}

/** Query rows keyed by their first column, the page. */
function byPage(rows: unknown[][]): Map<unknown, unknown[]> {
  return new Map(rows.map((row) => [row[0], row]));
}

// ─── Handler: Generate Insights (STRATEGIC LLM - weekly) ─────────────────────

async function generateInsights(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return;

  const db = getDb();

  // A paid call. Reading clients with the shared key, and filling in a project id
  // from a release, gave many more of them the data this report needs. Neither may
  // start buying it: only a client an operator set up with both gets it by default.
  const [client] = await db
    .select({ posthogApiKey: schema.clients.posthogApiKey, config: schema.clients.config })
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);
  const filledIn =
    (client?.config as { posthog_project_from_handoff?: unknown } | null | undefined)
      ?.posthog_project_from_handoff === true;
  const setUpByOperator = Boolean(client?.posthogApiKey?.trim()) && !filledIn;
  if (!setUpByOperator && !getConfig().BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED) {
    logger.info(
      { clientId, clientDomain },
      "Behavior insights skipped: no operator set this client up with its own PostHog key and project, and BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED is off",
    );
    return;
  }

  const notifications = getNotificationService();

  // Get last 7 days of engagement data
  const oneWeekAgo = new Date(Date.now() - 7 * 86400000);

  const engagement = await db
    .select()
    .from(schema.pageEngagement)
    .where(
      and(
        eq(schema.pageEngagement.clientId, clientId),
        gte(schema.pageEngagement.computedAt, oneWeekAgo),
      ),
    )
    .orderBy(desc(schema.pageEngagement.totalPageviews));

  if (engagement.length < 3) {
    logger.info({ clientDomain }, "Insufficient engagement data for insights");
    return;
  }

  // Compute rankings
  const topByEngagement = [...engagement]
    .sort((a, b) => {
      const scoreA = (a.avgTimeOnPage || 0) * (scrollFraction(a.avgScrollDepth) || 0.5);
      const scoreB = (b.avgTimeOnPage || 0) * (scrollFraction(b.avgScrollDepth) || 0.5);
      return scoreB - scoreA;
    })
    .slice(0, 5);

  const deadEnds = engagement
    .filter((e) => (e.exitRate || 0) > 0.7 && (e.totalPageviews || 0) >= 5)
    .slice(0, 5);

  const highBounce = engagement
    .filter((e) => (e.bounceRate || 0) > 0.8 && (e.totalPageviews || 0) >= 5)
    .slice(0, 5);

  // Generate strategic insights
  const insights = await generateText(
    "behavior-recommendations",
    `You are an expert conversion rate optimizer and SEO strategist. Analyze this website behavior data and provide actionable insights.

FORMAT: Return a structured report with:
1. TOP PERFORMERS (pages with best engagement — protect and promote these)
2. DEAD ENDS (high exit rate pages — need CTA improvements)
3. BOUNCE PROBLEMS (high bounce pages — content or UX issue)
4. RECOMMENDED ACTIONS (specific, prioritized actions the SEO Bot should take)
5. INTERNAL LINKING RECOMMENDATIONS (which pages should link to which)

Be specific. Reference actual page paths. Give concrete recommendations.`,
    `Domain: ${clientDomain}
Industry: ${clientConfig?.industry || "local service"}

TOP ENGAGEMENT PAGES:
${topByEngagement.map((p) => `${p.pagePath}: ${p.avgTimeOnPage === null ? "time not measured" : `${p.avgTimeOnPage.toFixed(0)}s avg time`}, ${p.avgScrollDepth === null ? "scroll not measured" : `${p.avgScrollDepth.toFixed(0)}% scroll`}, ${p.totalPageviews} views`).join("\n")}

DEAD ENDS (high exit rate):
${deadEnds.map((p) => `${p.pagePath}: ${((p.exitRate || 0) * 100).toFixed(0)}% exit rate, ${p.totalPageviews} views`).join("\n")}

HIGH BOUNCE PAGES:
${highBounce.map((p) => `${p.pagePath}: ${((p.bounceRate || 0) * 100).toFixed(0)}% bounce rate, ${p.totalPageviews} views`).join("\n")}

TOTAL PAGES TRACKED: ${engagement.length}
TOTAL WEEKLY PAGEVIEWS: ${engagement.reduce((sum, e) => sum + (e.totalPageviews || 0), 0)}

Generate the behavior intelligence report:`,
    { clientId, module: "behavior-intelligence", purpose: "weekly-insights" },
  );

  // Send to operator
  await notifications.sendAlert({
    title: `Behavior Intelligence Report: ${clientDomain}`,
    message: insights,
    severity: "info",
    clientDomain,
    module: "behavior-intelligence",
    data: {
      topPages: topByEngagement.map((p) => p.pagePath),
      deadEnds: deadEnds.map((p) => p.pagePath),
      highBounce: highBounce.map((p) => p.pagePath),
      totalPageviews: engagement.reduce((sum, e) => sum + (e.totalPageviews || 0), 0),
    },
  });

  // Store outcome for feedback loop
  await db.insert(schema.actionOutcomes).values({
    clientId,
    module: "behavior-intelligence",
    action: "weekly_insights_generated",
    executedAt: new Date(),
    learnings: `Top: ${topByEngagement[0]?.pagePath || "N/A"}, Dead-end: ${deadEnds[0]?.pagePath || "none"}, Bounce: ${highBounce[0]?.pagePath || "none"}`,
  });

  logger.info({ clientDomain }, "Behavior insights generated and sent");
}

// ─── Register Handlers ───────────────────────────────────────────────────────

export function registerBehaviorHandlers(scheduler: Scheduler): void {
  scheduler.registerHandler("behavior:pull-engagement", pullEngagementData);
  scheduler.registerHandler("behavior:generate-insights", generateInsights);
  logger.info("Behavior Intelligence handlers registered");
}
