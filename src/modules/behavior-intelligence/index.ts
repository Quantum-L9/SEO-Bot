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
 * - Daily engagement data pull from PostHog, one complete UTC day at a time (zero tokens)
 * - Page performance scoring (session length × scroll depth)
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
import { nothingToDo } from "../../core/nothing-to-do.js";
import type { Scheduler } from "../../core/scheduler.js";
import { generateText } from "../../llm/module-calls.js";
import { getNotificationService } from "../../services/notifications.js";
import { type AnalyticsScope, queryUrl, resolveAnalyticsScope } from "./analytics-scope.js";
import {
  completeDays,
  type HogQlQuery,
  landingPagesQuery,
  landingSegmentsQuery,
  MAX_ROWS,
  MIN_EXIT_SESSIONS,
  measured,
  measuredRate,
  pageMetricsQuery,
  pageSessionsQuery,
  type UtcDay,
} from "./engagement-queries.js";
import {
  type EngagementDayRow,
  engagementCoverage,
  type LandingSegment,
  saveEngagementDay,
} from "./engagement-store.js";
import { type PageSummary, summarizeEngagement } from "./engagement-summary.js";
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

  /**
   * Rows of a query. A failed or unreadable answer throws: no rows would say that
   * nobody visited, and the day would be stored as read.
   */
  async query(projectId: string, { sql, values }: HogQlQuery): Promise<unknown[][]> {
    let results: unknown;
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
      results = response.data?.results;
    } catch (error: unknown) {
      // Status or transport code only: an axios error object carries the headers.
      const failure = axios.isAxiosError(error)
        ? (error.response?.status ?? error.code ?? "network")
        : "unknown";
      throw new Error(`PostHog engagement query failed (${failure})`);
    }
    if (!Array.isArray(results)) throw new Error("PostHog engagement query failed (unreadable)");
    return results.filter(Array.isArray);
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

/** Days looked back for one that was never read: a failed or skipped run is made up for. */
const CATCH_UP_DAYS = 7;
/** What `page_engagement.page_path` holds. */
const MAX_PATH_LENGTH = 500;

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
    nothingToDo(logger, job, `no PostHog data to read: ${scope.reason}`);
    return;
  }
  const posthog = new PostHogClient(config.POSTHOG_API_URL, scope.queryKey);

  // Yesterday is always read, because events can arrive late and reading it again
  // corrects it. An earlier day is read when no run has. Oldest first, so a failure
  // leaves no gap behind the days that were stored.
  const days = completeDays(new Date(), CATCH_UP_DAYS);
  const covered = new Set(
    (await engagementCoverage(clientId, days[0].day)).map((coverage) => coverage.measuredOn),
  );
  const due = days.filter(({ day }, index) => index === days.length - 1 || !covered.has(day));

  logger.info(
    { clientDomain, days: due.map(({ day }) => day) },
    "Pulling engagement data from PostHog",
  );
  // One bad day does not cost the others: each is stored or not on its own, and the job
  // still fails so that the day is seen and read again.
  let failure: unknown;
  for (const day of due) {
    try {
      await pullDay(posthog, scope, day, clientId, clientDomain);
    } catch (error: unknown) {
      logger.error(
        {
          clientDomain,
          day: day.day,
          error: error instanceof Error ? error.message : String(error),
        },
        "Engagement day not stored",
      );
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

/** Read one day whole, then store it. A query that fails stores nothing of the day. */
async function pullDay(
  posthog: PostHogClient,
  { projectId, hosts }: Extract<AnalyticsScope, { status: "ok" }>,
  day: UtcDay,
  clientId: string,
  clientDomain: string,
): Promise<void> {
  const pages = await posthog.query(projectId, pageMetricsQuery(hosts, day));
  const sessionRows = await posthog.query(projectId, pageSessionsQuery(hosts, day));
  const landingRows = await posthog.query(projectId, landingPagesQuery(hosts, day));
  const segmentRows = await posthog.query(projectId, landingSegmentsQuery(hosts, day));
  const truncated = [pages, sessionRows, landingRows, segmentRows].some(
    (rows) => rows.length > MAX_ROWS,
  );
  const sessions = byPage(sessionRows);
  const landings = byPage(landingRows);
  const segments = segmentsByPage(segmentRows);

  // A page the session queries say nothing about has an unknown rate, not a rate
  // of 0: a stored 0 reads as "nobody ever leaves here".
  const rows: EngagementDayRow[] = [];
  let unstorable = 0;
  for (const [page, pageviews, visitors, scroll, ctaClicks, formAttempts] of pages.slice(
    0,
    MAX_ROWS,
  )) {
    if (typeof page !== "string") continue;
    // Anyone can ask a site for any address. One the column cannot hold is no page of
    // the site, and must not take the whole day with it.
    if (page.length > MAX_PATH_LENGTH || page.includes("\u0000")) {
      unstorable++;
      continue;
    }
    const session = sessions.get(page);
    const sessionCount = measured(session?.[1]);
    rows.push({
      pagePath: page,
      avgTimeOnPage: measured(session?.[4]),
      avgScrollDepth: measuredScrollPercent(scroll),
      bounceRate: measuredRate(landings.get(page)?.[2]),
      exitRate:
        sessionCount !== null && sessionCount >= MIN_EXIT_SESSIONS
          ? measuredRate(session?.[3])
          : null,
      uniqueVisitors: measured(visitors),
      totalPageviews: measured(pageviews),
      sessions: sessionCount,
      exits: measured(session?.[2]),
      exitsAfterAction: measured(session?.[5]),
      ctaClicks: measured(ctaClicks),
      formAttempts: measured(formAttempts),
      landings: segments.get(page) ?? [],
    });
  }

  await saveEngagementDay(
    clientId,
    { measuredOn: day.day, readAt: new Date().toISOString(), pages: rows.length, truncated },
    rows,
  );
  if (unstorable > 0) {
    logger.warn(
      { clientDomain, day: day.day, unstorable },
      "Addresses too long to be pages left out",
    );
  }
  if (truncated) {
    logger.warn({ clientDomain, day: day.day, limit: MAX_ROWS }, "Engagement day cut at its limit");
  }
  logger.info({ clientDomain, day: day.day, pagesTracked: rows.length }, "Engagement data stored");
}

/** Query rows keyed by their first column, the page. */
function byPage(rows: unknown[][]): Map<unknown, unknown[]> {
  return new Map(rows.map((row) => [row[0], row]));
}

/** Rows of `landingSegmentsQuery` by landing page. */
function segmentsByPage(rows: unknown[][]): Map<string, LandingSegment[]> {
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
  const byLanding = new Map<string, LandingSegment[]>();
  for (const [page, channel, device, sessionCount, actedCount] of rows) {
    const sessions = measured(sessionCount);
    const acted = measured(actedCount);
    if (typeof page !== "string" || sessions === null || acted === null) continue;
    const segment = { channel: text(channel), device: text(device), sessions, acted };
    const known = byLanding.get(page);
    if (known) known.push(segment);
    else byLanding.set(page, [segment]);
  }
  return byLanding;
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
    nothingToDo(
      logger,
      job,
      "no operator set this client up with its own PostHog key and project, and BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED is off",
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

  // One figure per page. The rows are pages on days, and one page is not five.
  const pages = summarizeEngagement(engagement);
  if (pages.length < 3) {
    nothingToDo(logger, job, "fewer than three pages have engagement data");
    return;
  }

  // Compute rankings. A page whose scroll or session length was not measured has no
  // score: an assumed one would rank it against pages that were measured.
  const score = (page: PageSummary) => {
    const scroll = scrollFraction(page.scrollPercent);
    return scroll === null || page.sessionSeconds === null ? null : page.sessionSeconds * scroll;
  };
  const topByEngagement = pages
    .flatMap((page) => {
      const value = score(page);
      return value === null ? [] : [{ page, value }];
    })
    .sort((a, b) => b.value - a.value)
    .slice(0, 5)
    .map(({ page }) => page);

  // A visitor who clicked a CTA or sent a form and then left is not a dead end.
  const leaving = (page: PageSummary) => page.exitRateWithoutAction ?? page.exitRate;
  const deadEnds = pages.filter((p) => (leaving(p) ?? 0) > 0.7 && p.pageviews >= 5).slice(0, 5);
  const highBounce = pages.filter((p) => (p.bounceRate ?? 0) > 0.8 && p.pageviews >= 5).slice(0, 5);
  const totalPageviews = pages.reduce((sum, page) => sum + page.pageviews, 0);
  const percent = (rate: number | null) => `${((rate ?? 0) * 100).toFixed(0)}%`;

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
${topByEngagement.map((p) => `${p.pagePath}: ${(p.sessionSeconds ?? 0).toFixed(0)}s average length of the visits that included it, ${(p.scrollPercent ?? 0).toFixed(0)}% scroll, ${p.pageviews} views`).join("\n")}

DEAD ENDS (high exit rate):
${deadEnds.map((p) => `${p.pagePath}: ${percent(leaving(p))} of visits ended here without a CTA click or form attempt, ${p.pageviews} views`).join("\n")}

HIGH BOUNCE PAGES:
${highBounce.map((p) => `${p.pagePath}: ${percent(p.bounceRate)} bounce rate, ${p.pageviews} views`).join("\n")}

TOTAL PAGES TRACKED: ${pages.length}
TOTAL WEEKLY PAGEVIEWS: ${totalPageviews}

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
      totalPageviews,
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
