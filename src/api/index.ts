/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - API Server (Fastify — sole HTTP server)
 *
 * T2.2 FIX: Express server removed from src/index.ts.
 * All HTTP traffic now routes through this single Fastify instance.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import cors from "@fastify/cors";
import formBody from "@fastify/formbody";
import helmet from "@fastify/helmet";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { getConfig } from "../core/config.js";
import { getDb, schema } from "../core/database/index.js";
import { createModuleLogger } from "../core/logger.js";
import { getScheduler, isTriggerableJob, TRIGGERABLE_JOBS } from "../core/scheduler.js";
import { PACKAGE_VERSION } from "../core/version.js";
import { getDailyLlmSpend } from "../llm/index.js";
import { headlineVitals } from "../modules/web-vitals/headline.js";
import { primaryMarketRows, storedLocationName } from "../services/search-markets.js";
import { registerAdvertisingRoutes } from "./advertising/index.js";
import { registerBuildIntelligenceRoutes } from "./build-intelligence.js";
import { projectClientForApi } from "./client-projection.js";
import { registerClientRoutes } from "./clients/register.js";
import { registerDashboard } from "./dashboard.js";
import { registerImprovementProposalRoutes } from "./improvement-proposals.js";
import { registerReportingRoutes } from "./reporting.js";
import { registerOutcomeReportRoutes } from "./reports/outcome.js";
import { registerSearchConsoleConsent } from "./search-console-consent.js";
import { registerSearchReadinessRoute } from "./search-readiness.js";
import { registerApiSecurity } from "./security.js";

const logger = createModuleLogger("api");

/**
 * Maximum time the server waits to receive a complete inbound request, in ms.
 * Matches Node's own default; stated explicitly so it is never set to 0 again
 * (that disables slowloris protection without affecting handler duration).
 */
const INBOUND_REQUEST_TIMEOUT_MS = 300_000;

/**
 * The HTTP status carried by a thrown value, if any. Fastify and its plugins
 * attach a numeric `statusCode` to the errors they raise (validation, body
 * parsing, …); anything else has no status of its own.
 */
function errorStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return undefined;
  const { statusCode } = error;
  return typeof statusCode === "number" ? statusCode : undefined;
}

/** The message of a thrown value: an Error's, an error-like object's, else its string form. */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const { message } = error;
    if (typeof message === "string") return message;
  }
  return String(error);
}

/**
 * Build the fully-configured Fastify instance WITHOUT binding a port. Extracted
 * from startApiServer so the routes (security, projections, manual trigger) are
 * injectable in tests via `app.inject` — behavior is identical to the listening
 * server; only the `listen` call is separated out.
 */
export async function buildApiServer(): Promise<FastifyInstance> {
  // trustProxy so request.ip (and the per-IP rate limiter) use X-Forwarded-For
  // when deployed behind a reverse proxy / tunnel. Explicit + configurable.
  const app = Fastify({
    logger: false,
    trustProxy: getConfig().TRUST_PROXY,
  });
  // Node's requestTimeout bounds how long the server waits to RECEIVE a
  // complete request; it does not bound handler execution. (Measured on Node
  // 22: requestTimeout=2s with a 4s handler still returns 200 after ~4s.) So
  // disabling it never protected the long build-intelligence generations —
  // it only removed the slowloris guard, letting any caller, including
  // unauthenticated ones on /api/clients/register, hold an incomplete request
  // body open forever. Keep a finite inbound deadline. Long generation is
  // bounded per endpoint by the handler itself and by client timeouts.
  // Fastify defaults its own `requestTimeout` option to 0 (disabled) and copies
  // it onto the Node http.Server, so set the finite value on that server
  // directly — the one place it takes effect whatever the factory default.
  app.server.requestTimeout = INBOUND_REQUEST_TIMEOUT_MS;

  await app.register(helmet);
  await app.register(formBody);
  // Operator-only surface: CORS disabled (same-origin) unless an explicit
  // allow-list is configured. `origin: true` (reflect any origin) removed.
  const allowedOrigins = getConfig().DASHBOARD_ALLOWED_ORIGINS;
  await app.register(cors, {
    origin: allowedOrigins
      ? allowedOrigins
          .split(",")
          .map((o) => o.trim())
          .filter(Boolean)
      : false,
    credentials: true,
  });

  // Rate limiting + operator authentication, before any route.
  registerApiSecurity(app);

  // Fastify 5 types the handler's `error` as `unknown` (a route may throw any
  // value), so narrow it instead of assuming a FastifyError.
  app.setErrorHandler((error, request, reply) => {
    logger.error({ err: error, url: request.url, method: request.method }, "API route error");
    const status = errorStatusCode(error) ?? 500;
    // Don't leak internal error detail on 5xx; 4xx messages are safe (validation, etc.).
    reply
      .status(status)
      .send({ error: status < 500 ? errorMessage(error) : "Internal Server Error" });
  });

  await registerDashboard(app);
  await registerClientRoutes(app);
  await registerBuildIntelligenceRoutes(app);
  await registerImprovementProposalRoutes(app);
  await registerReportingRoutes(app);
  await registerOutcomeReportRoutes(app);
  await registerSearchReadinessRoute(app);
  await registerSearchConsoleConsent(app);
  await registerAdvertisingRoutes(app);

  app.get("/health", async () => {
    const db = getDb();
    const scheduler = getScheduler();
    let dbOk = false;
    try {
      await db.execute(sql`SELECT 1`);
      dbOk = true;
    } catch {
      /* noop */
    }
    return {
      status: dbOk ? "healthy" : "degraded",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      components: {
        database: dbOk ? "connected" : "disconnected",
        scheduler: scheduler.isRunning() ? "active" : "stopped",
      },
      version: PACKAGE_VERSION,
    };
  });

  app.get("/api/status", async () => {
    const db = getDb();
    const clients = await db
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.active, true))
      .orderBy(schema.clients.name);
    return {
      status: "running",
      activeClients: clients.length,
      clients: clients.map((c) => ({ id: c.id, domain: c.domain, industry: c.industry })),
      uptime: process.uptime(),
    };
  });

  app.get("/api/llm-spend", async () => {
    return {
      dailySpend: await getDailyLlmSpend(),
      timestamp: new Date().toISOString(),
    };
  });

  // Column allow-list — NEVER serialize posthogApiKey / posthogProjectId.
  //
  // `config` is included because it is operator-facing configuration, but it is
  // a JSONB blob and a column allow-list cannot see inside one: it carries
  // `site_deployment.githubToken` and `.vercelDeployHook`. Every response below
  // passes the row through `projectClientForApi`, which redacts those.
  const publicClientColumns = {
    id: schema.clients.id,
    name: schema.clients.name,
    domain: schema.clients.domain,
    industry: schema.clients.industry,
    city: schema.clients.city,
    state: schema.clients.state,
    country: schema.clients.country,
    config: schema.clients.config,
    active: schema.clients.active,
    createdAt: schema.clients.createdAt,
    updatedAt: schema.clients.updatedAt,
  };

  app.get("/api/clients", async () => {
    const db = getDb();
    const clients = await db
      .select(publicClientColumns)
      .from(schema.clients)
      .where(eq(schema.clients.active, true))
      .orderBy(schema.clients.name);
    return { clients: clients.map(projectClientForApi) };
  });

  app.get<{ Params: { clientId: string } }>("/api/clients/:clientId", async (request) => {
    const db = getDb();
    const { clientId } = request.params;
    const [client] = await db
      .select(publicClientColumns)
      .from(schema.clients)
      .where(eq(schema.clients.id, clientId))
      .limit(1);
    if (!client) return { error: "Client not found" };
    const rankings = await db
      .select()
      .from(schema.serpRankings)
      .where(eq(schema.serpRankings.clientId, clientId))
      .orderBy(desc(schema.serpRankings.checkedAt))
      .limit(20);
    const vitals = await db
      .select()
      .from(schema.webVitals)
      .where(eq(schema.webVitals.clientId, clientId))
      .orderBy(desc(schema.webVitals.measuredAt))
      // One check stores up to 25 readings; the old 10 would now cut one short.
      .limit(50);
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
      .orderBy(desc(schema.pageEngagement.totalPageviews))
      .limit(10);
    const prospects = await db
      .select()
      .from(schema.linkProspects)
      .where(eq(schema.linkProspects.clientId, clientId))
      .orderBy(desc(schema.linkProspects.createdAt))
      .limit(10);
    const citations = await db
      .select()
      .from(schema.aeoCitations)
      .where(eq(schema.aeoCitations.clientId, clientId))
      .orderBy(desc(schema.aeoCitations.checkedAt))
      .limit(10);
    return {
      client: projectClientForApi(client),
      rankings,
      vitals,
      engagement,
      prospects,
      citations,
    };
  });

  app.get<{ Params: { clientId: string } }>("/api/clients/:clientId/report", async (request) => {
    const db = getDb();
    const { clientId } = request.params;
    const oneWeekAgo = new Date(Date.now() - 7 * 86400000);
    const checked = await db
      .select()
      .from(schema.serpRankings)
      .where(
        and(
          eq(schema.serpRankings.clientId, clientId),
          gte(schema.serpRankings.checkedAt, oneWeekAgo),
        ),
      )
      .orderBy(desc(schema.serpRankings.checkedAt));
    const rankings = primaryMarketRows(checked);
    const improved = rankings.filter(
      (r) => r.previousPosition && r.position && r.position < r.previousPosition,
    );
    const declined = rankings.filter(
      (r) => r.previousPosition && r.position && r.position > r.previousPosition,
    );
    const vitals = await headlineVitals(clientId);
    const newProspects = await db
      .select()
      .from(schema.linkProspects)
      .where(
        and(
          eq(schema.linkProspects.clientId, clientId),
          gte(schema.linkProspects.createdAt, oneWeekAgo),
        ),
      );
    const citations = await db
      .select()
      .from(schema.aeoCitations)
      .where(
        and(
          eq(schema.aeoCitations.clientId, clientId),
          gte(schema.aeoCitations.checkedAt, oneWeekAgo),
        ),
      );
    const citationRate =
      citations.length > 0
        ? ((citations.filter((c) => c.cited).length / citations.length) * 100).toFixed(1)
        : "N/A";
    return {
      period: { from: oneWeekAgo.toISOString(), to: new Date().toISOString() },
      rankings: {
        location: rankings[0] ? storedLocationName(rankings[0]) : null,
        total: rankings.length,
        improved: improved.length,
        declined: declined.length,
        topMovers: improved
          .slice(0, 5)
          .map((r) => ({ keyword: r.keyword, from: r.previousPosition, to: r.position })),
      },
      vitals: {
        latestLcp: vitals?.lcp.value ?? null,
        latestCls: vitals?.cls.value ?? null,
        latestInp: vitals?.inp.value ?? null,
        rating: vitals?.rating ?? "not_assessed",
        /** Which reading the values are of; null when there is none. */
        basis: vitals
          ? {
              source: vitals.source,
              scope: vitals.scope,
              device: vitals.device,
              measuredAt: vitals.measuredAt.toISOString(),
            }
          : null,
      },
      linkBuilding: {
        newProspects: newProspects.length,
        readyForOutreach: newProspects.filter((p) => p.status === "ready").length,
        // `outreach_queued` is a stored draft: nothing in this repo sends it.
        outreachDrafted: newProspects.filter((p) => p.status === "outreach_queued").length,
        /** @deprecated Always 0. Kept so an existing reader of this field still parses. */
        outreachSent: 0,
      },
      aeo: { queriesChecked: citations.length, citationRate: `${citationRate}%` },
    };
  });

  app.post<{ Params: { clientId: string }; Body: { module: string } }>(
    "/api/clients/:clientId/trigger",
    async (request) => {
      const { clientId } = request.params;
      const { module } = request.body as { module?: string };
      const scheduler = getScheduler();
      // Single allow-list, shared with the intelligence plane's action planner
      // (src/core/scheduler.ts). Two copies of this list is how an excluded
      // job ends up reachable from one caller but not the other.
      if (!module || !isTriggerableJob(module))
        return { error: `Invalid module. Valid: ${TRIGGERABLE_JOBS.join(", ")}` };
      const db = getDb();
      const [client] = await db
        .select()
        .from(schema.clients)
        .where(eq(schema.clients.id, clientId))
        .limit(1);
      if (!client) return { error: "Client not found" };
      await scheduler.addJob(module, {
        clientId: client.id,
        clientDomain: client.domain,
        clientConfig: client.config,
      });
      return { success: true, message: `Job ${module} queued for ${client.domain}` };
    },
  );

  app.get("/api/token-budget", async () => {
    const db = getDb();
    const today = new Date().toISOString().split("T")[0];
    const outcomes = await db
      .select()
      .from(schema.actionOutcomes)
      .where(gte(schema.actionOutcomes.executedAt, new Date(today)))
      .orderBy(desc(schema.actionOutcomes.executedAt));
    return {
      date: today,
      month: today.slice(0, 7),
      todayActions: outcomes.length,
      message: "Detailed token tracking available in logs",
    };
  });

  return app;
}

export async function startApiServer(port: number = 3100): Promise<void> {
  const app = await buildApiServer();
  try {
    await app.listen({ port, host: "0.0.0.0" });
    logger.info({ port }, "API server started (Fastify — sole HTTP server)");
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ error: message }, "API server failed to start");
    throw error;
  }
}
