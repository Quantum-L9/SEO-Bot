/* L9_META
 * layer: api
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Operator Dashboard
 *
 * Server-rendered HTML dashboard (no frontend framework required).
 * One dashboard to rule them all — portfolio view + client drill-down.
 * Password-protected, operator-only access.
 *
 * Routes:
 *   GET /dashboard              → Portfolio overview (all clients)
 *   GET /dashboard/intelligence → What the bot concluded, and whether it worked
 *   GET /dashboard/:clientId    → Client drill-down
 *   GET /dashboard/approvals    → Pending approvals queue, and accepted and released proposals
 *   POST /dashboard/approve/:id → Approve a pending action
 *   POST /dashboard/reject/:id  → Reject a pending action
 *   POST /dashboard/withdraw-acceptance/:id → Take an acceptance back
 *   POST /dashboard/withdraw-release/:id    → Report that its release was withdrawn
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  countedSpend,
  defaultSpendLedgerDir,
  type SpendTotals,
} from "../build-intelligence/spend-ledger.js";
import { getDb, schema } from "../core/database/index.js";
import { escapeHtml } from "../core/html.js";
import { createModuleLogger } from "../core/logger.js";
import { safeErrorMessage } from "../core/redact.js";
import { type PlanTemplate, planTemplateFor } from "../intelligence/action-planner.js";
import {
  type ProposalRow,
  proposalColumns,
  proposalSiteColumns,
  releaseCandidateSql,
  unreleasedSql,
  unsealableReason,
} from "../intelligence/release-candidates.js";
import { withdrawAcceptance, withdrawRelease } from "../intelligence/release-withdrawal.js";
import type { OpportunityType } from "../intelligence/types.js";
import {
  type PageSummary,
  summarizeEngagement,
} from "../modules/behavior-intelligence/engagement-summary.js";
import { headlineVitals } from "../modules/web-vitals/headline.js";
import type { LinkObservation } from "../reporting/growth-report.js";
import { loadEngagement, loadLinks } from "../reporting/growth-report-data.js";
import type { ReportingQueryRequest } from "../reporting/query-compiler.js";
import { executeReportingQuery } from "../reporting/query-gateway.js";
import { getRefreshStatus } from "../reporting/refresh.js";
import { alertChannels, NO_ALERT_CHANNEL } from "../services/notifications.js";
import {
  currentPrimaryMarketSql,
  placeLabel,
  rankingMarketKeySql,
  storedLocationName,
} from "../services/search-markets.js";

const logger = createModuleLogger("dashboard");

export { escapeHtml };

const esc = escapeHtml;

// ─── Presentation helpers ─────────────────────────────────────────────────────
// Extracted from inline nested ternaries so each mapping is a single, testable
// statement (keeps template literals flat and readable).

function healthBadgeClass(rating: unknown): string {
  if (rating === "good") return "good";
  if (rating === "needs_improvement") return "warning";
  if (rating === "not_assessed") return "pending";
  return "critical";
}

function riskBadgeClass(level: unknown): string {
  if (level === "low") return "good";
  if (level === "medium") return "warning";
  return "critical";
}

function rankDeltaColor(position: number | undefined, previous: number | undefined): string {
  if (!position || !previous) return "#94a3b8";
  if (position < previous) return "#6ee7b7";
  if (position > previous) return "#fca5a5";
  return "#94a3b8";
}

function rankDeltaText(position: number | undefined, previous: number | undefined): string {
  if (!position || !previous) return "—";
  if (position < previous) return `+${previous - position}`;
  if (position > previous) return `-${position - previous}`;
  return "=";
}

// ─── Intelligence panels (ADR-0016, contract C4) ──────────────────────────────
//
// Read through the reporting GATEWAY, never straight off the tables. The gateway
// audits before it executes, holds a read-only transaction, applies a statement
// timeout, and projects per audience. A dashboard that queried the tables
// directly would be a second, unaudited read path — and the audit log exists
// precisely so there is only one.

const DASHBOARD_ACTOR = {
  id: "dashboard",
  type: "human" as const,
  surface: "dashboard",
  audience: "operator" as const,
};

interface PanelResult {
  readonly rows: readonly Record<string, unknown>[];
  /** Set when the panel could not be loaded. Rendered in place of the rows. */
  readonly error: string | null;
}

/**
 * Run one named query for a panel.
 *
 * A failure is captured, not thrown. These views arrive with migration 0005, and
 * a dashboard that 500s wholesale because one view is missing takes the working
 * panels down with it — including the approvals queue an operator may be trying
 * to reach. Each panel says what went wrong in its own box instead.
 */
async function panel(request: ReportingQueryRequest): Promise<PanelResult> {
  try {
    const result = await executeReportingQuery(request, DASHBOARD_ACTOR);
    return { rows: result.rows, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ view: request.view, err: message }, "Intelligence panel query failed");
    return { rows: [], error: message };
  }
}

/**
 * Age of the materialized snapshots, worst first.
 *
 * Surfaced inline rather than on a separate page: an operator reading a stale
 * number without knowing it is stale is worse served than one shown no number.
 */
async function snapshotAges(): Promise<{ rows: RefreshAgeRow[]; error: string | null }> {
  try {
    const status = await getRefreshStatus();
    const rows = status
      .map((row) => ({
        viewName: row.viewName,
        ageMinutes: Math.round(row.ageSeconds / 60),
        status: row.status,
      }))
      .sort((a, b) => b.ageMinutes - a.ageMinutes);
    return { rows, error: null };
  } catch (error) {
    return { rows: [], error: error instanceof Error ? error.message : String(error) };
  }
}

interface RefreshAgeRow {
  viewName: string;
  ageMinutes: number;
  status: string;
}

// ─── Dashboard Registration ───────────────────────────────────────────────────

export async function registerDashboard(app: FastifyInstance): Promise<void> {
  // ─── Portfolio Overview ───────────────────────────────────────────────────

  app.get("/dashboard", async (_request, reply) => {
    const db = getDb();

    const clients = await db
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.active, true))
      .orderBy(schema.clients.name);

    // Get pending approval count
    const pendingResult = await db
      .select({
        count: sql<number>`COUNT(*)`,
      })
      .from(schema.actionLog)
      .where(eq(schema.actionLog.status, "pending_approval"));

    const pendingCount = pendingResult[0]?.count || 0;

    // Get today's global spend
    const today = new Date().toISOString().split("T")[0];
    const spendResult = await db
      .select({
        total: sql<number>`COALESCE(SUM(cost), 0)`,
      })
      .from(schema.llmUsage)
      .where(gte(schema.llmUsage.timestamp, new Date(today)));

    const todaySpend = spendResult[0]?.total || 0;

    // Get per-client health scores (simplified: based on latest vitals rating)
    const clientSummaries = await Promise.all(
      clients.map(async (client) => {
        const vitals = await headlineVitals(client.id);

        const [latestRanking] = await db
          .select({
            avgPos: sql<number>`AVG(position)`,
          })
          .from(schema.serpRankings)
          .where(
            and(
              eq(schema.serpRankings.clientId, client.id),
              // One market: positions of two places have no common average.
              sql`${rankingMarketKeySql()} = ${currentPrimaryMarketSql(client.id)}`,
            ),
          );

        const clientPending = await db
          .select({
            count: sql<number>`COUNT(*)`,
          })
          .from(schema.actionLog)
          .where(
            and(
              eq(schema.actionLog.clientId, client.id),
              eq(schema.actionLog.status, "pending_approval"),
            ),
          );

        return {
          ...client,
          healthRating: vitals?.rating ?? "not_assessed",
          lookedUp: hasSearchTerms(client.config),
          avgPosition: latestRanking?.avgPos ? Math.round(latestRanking.avgPos * 10) / 10 : null,
          pendingApprovals: clientPending[0]?.count || 0,
        };
      }),
    );

    const html = renderPortfolio(clientSummaries, pendingCount, todaySpend, spentToday());
    reply.type("text/html").send(html);
  });

  // ─── Intelligence: what the bot concluded, and whether it worked ──────────
  //
  // Declared BEFORE /dashboard/:clientId. Fastify's radix router prefers a
  // static segment over a parameter, but stating the order here means the page
  // does not depend on that preference holding for a future router change —
  // "intelligence" resolving as a client id would 404 with no clue why.

  app.get("/dashboard/intelligence", async (_request, reply) => {
    // Sequential, not Promise.all: each gateway query holds a connection for the
    // length of its statement timeout, and four at once on an operator page
    // refresh is a self-inflicted connection spike on the box running the bot.
    const opportunities = await panel({
      view: "intelligence_opportunities_live",
      orderBy: "score_desc",
      limit: 20,
    });
    const decisions = await panel({
      view: "intelligence_decisions_recent",
      filters: { days: 7 },
      orderBy: "created_at_desc",
      limit: 20,
    });
    const pending = await panel({
      view: "intelligence_experiments_pending",
      orderBy: "soonest_first",
      limit: 20,
    });
    const outcomes = await panel({
      view: "intelligence_outcomes_measured",
      orderBy: "measured_at_desc",
      limit: 20,
    });
    const freshness = await snapshotAges();

    reply
      .type("text/html")
      .send(renderIntelligence({ opportunities, decisions, pending, outcomes, freshness }));
  });

  // ─── Client Drill-Down ────────────────────────────────────────────────────

  app.get<{ Params: { clientId: string } }>("/dashboard/:clientId", async (request, reply) => {
    const db = getDb();
    const { clientId } = request.params;

    const [client] = await db
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, clientId))
      .limit(1);

    if (!client) {
      reply.status(404).send("Client not found");
      return;
    }

    const oneWeekAgo = new Date(Date.now() - 7 * 86400000);

    // Rankings
    const rankings = await db
      .select()
      .from(schema.serpRankings)
      .where(
        and(
          eq(schema.serpRankings.clientId, clientId),
          gte(schema.serpRankings.checkedAt, oneWeekAgo),
        ),
      )
      .orderBy(desc(schema.serpRankings.checkedAt))
      .limit(20);

    // Actions taken
    const actions = await db
      .select()
      .from(schema.actionLog)
      .where(
        and(eq(schema.actionLog.clientId, clientId), gte(schema.actionLog.createdAt, oneWeekAgo)),
      )
      .orderBy(desc(schema.actionLog.createdAt))
      .limit(20);

    // What visitors did and which links exist, by the rules of the outcome report.
    const now = new Date();
    const engagement = summarizeEngagement(
      (await loadEngagement(clientId, { from: new Date(now.getTime() - 28 * 86400000), to: now }))
        .rows,
    ).slice(0, 10);
    const links = await loadLinks(clientId);

    const html = renderClientDetail(client, rankings, actions, engagement, links);
    reply.type("text/html").send(html);
  });

  // ─── Pending Approvals ────────────────────────────────────────────────────

  app.get("/dashboard/approvals", async (_request, reply) => {
    const db = getDb();

    const pending = await db
      .select()
      .from(schema.actionLog)
      .where(eq(schema.actionLog.status, "pending_approval"))
      .orderBy(desc(schema.actionLog.createdAt));

    // Enrich with client names
    const enriched = await Promise.all(
      pending.map(async (action) => {
        const [client] = await db
          .select({ name: schema.clients.name, domain: schema.clients.domain })
          .from(schema.clients)
          .where(eq(schema.clients.id, action.clientId))
          .limit(1);
        return {
          ...action,
          clientName: client?.name || "Unknown",
          clientDomain: client?.domain || "",
        };
      }),
    );

    const html = renderApprovals(enriched, await loadWaiting(), await loadReleased());
    reply.type("text/html").send(html);
  });

  // ─── Approve Action ───────────────────────────────────────────────────────

  app.post<{ Params: { id: string }; Body: { option?: string } }>(
    "/dashboard/approve/:id",
    async (request, reply) => {
      const db = getDb();
      const { id } = request.params;
      const { option } = request.body ?? {};
      if (!UUID.test(id)) return refuse(reply, ALREADY_DECIDED);

      // Only a pending row: a decision already made, or a release already recorded
      // on it, must not be overwritten by a page somebody left open.
      const decided = await db
        .update(schema.actionLog)
        .set({
          status: "approved",
          approvedBy: OPERATOR,
          approvedAt: new Date(),
          selectedOption: option || null,
        })
        .where(and(eq(schema.actionLog.id, id), eq(schema.actionLog.status, "pending_approval")))
        .returning({ id: schema.actionLog.id });
      if (decided.length === 0) return refuse(reply, ALREADY_DECIDED);

      logger.info({ actionId: id, selectedOption: option }, "Action approved via dashboard");
      reply.redirect("/dashboard/approvals");
    },
  );

  // ─── Reject Action ────────────────────────────────────────────────────────

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    "/dashboard/reject/:id",
    async (request, reply) => {
      const db = getDb();
      const { id } = request.params;
      const { reason } = request.body ?? {};
      if (!UUID.test(id)) return refuse(reply, ALREADY_DECIDED);

      const decided = await db
        .update(schema.actionLog)
        .set({
          status: "rejected",
          rejectionReason: reason || "Rejected by operator",
        })
        .where(and(eq(schema.actionLog.id, id), eq(schema.actionLog.status, "pending_approval")))
        .returning({ id: schema.actionLog.id });
      if (decided.length === 0) return refuse(reply, ALREADY_DECIDED);

      logger.info({ actionId: id, reason }, "Action rejected via dashboard");
      reply.redirect("/dashboard/approvals");
    },
  );

  // ─── Take an Acceptance or a Release Back ─────────────────────────────────

  app.post<{ Params: { id: string } }>(
    "/dashboard/withdraw-acceptance/:id",
    async (request, reply) => {
      const { id } = request.params;
      if (UUID.test(id) && (await withdrawAcceptance(id, OPERATOR))) {
        return reply.redirect("/dashboard/approvals");
      }
      return refuse(
        reply,
        "This proposal is no longer waiting for a release: it was released or withdrawn meanwhile. Nothing was changed.",
      );
    },
  );

  app.post<{ Params: { id: string } }>(
    "/dashboard/withdraw-release/:id",
    async (request, reply) => {
      const { id } = request.params;
      const result = UUID.test(id)
        ? await withdrawRelease(id, OPERATOR)
        : ({ status: "not_released" } as const);
      if (result.status === "withdrawn") return reply.redirect("/dashboard/approvals");
      return refuse(
        reply,
        result.status === "measured"
          ? "This release was already measured, and its verdict describes the time it was live. Nothing was changed."
          : "No release is recorded on this proposal: it was withdrawn meanwhile. Nothing was changed.",
      );
    },
  );
}

/** An id of any other shape names no action, and the database would answer it with an error. */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Who the dashboard records: it has one shared operator login. */
const OPERATOR = "operator-dashboard";

const ALREADY_DECIDED =
  "This action is no longer pending: it was approved, rejected or removed meanwhile. Nothing was changed.";

/** A click the current state no longer allows. */
function refuse(reply: FastifyReply, message: string): FastifyReply {
  const content = `
    <div class="card">
      <p style="margin-bottom: 16px;">${esc(message)}</p>
      <a href="/dashboard/approvals" class="btn btn-view">Back to approvals</a>
    </div>`;
  return reply.status(409).type("text/html").send(baseLayout("Not changed", content));
}

// ─── Accepted and Released Proposals ──────────────────────────────────────────

/** Rows a list shows at most; the page says so when it is full. */
const PROPOSAL_LIST_LIMIT = 200;

interface WaitingRow extends ProposalRow {
  canonicalId: string | null;
}

/** Every client's accepted proposals no release has claimed, oldest approval first. */
async function loadWaiting(): Promise<WaitingRow[]> {
  return getDb()
    .select({
      ...proposalColumns(),
      ...proposalSiteColumns(),
      canonicalId: sql<string | null>`${schema.clients.config} ->> 'canonicalClientId'`,
    })
    .from(schema.actionLog)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.actionLog.clientId))
    .where(and(releaseCandidateSql(), unreleasedSql(schema.actionLog.metadata)))
    .orderBy(schema.actionLog.approvedAt, schema.actionLog.id)
    .limit(PROPOSAL_LIST_LIMIT);
}

interface ReleasedRow {
  id: string;
  clientDomain: string;
  action: string;
  description: string;
  metadata: unknown;
  executedAt: Date | null;
  experimentStatus: string | null;
  measurementEnd: Date | null;
}

/** Released proposals whose measurement has no verdict yet, newest release first. */
async function loadReleased(): Promise<ReleasedRow[]> {
  const { actionLog, clients, intelligenceExperiments: experiments } = schema;
  return getDb()
    .select({
      id: actionLog.id,
      clientDomain: clients.domain,
      action: actionLog.action,
      description: actionLog.description,
      metadata: actionLog.metadata,
      executedAt: actionLog.executedAt,
      experimentStatus: experiments.status,
      measurementEnd: experiments.measurementEnd,
    })
    .from(actionLog)
    .innerJoin(clients, eq(clients.id, actionLog.clientId))
    .leftJoin(experiments, sql`${experiments.id}::text = ${actionLog.metadata} ->> 'experiment_id'`)
    .where(
      and(
        eq(actionLog.status, "approved"),
        sql`${actionLog.metadata} -> 'release' IS NOT NULL`,
        sql`${experiments.result} ->> 'verdict' IS NULL`,
      ),
    )
    .orderBy(
      sql`${actionLog.metadata} #>> '{release,releasedAt}' DESC`,
      sql`${actionLog.metadata} #>> '{release,contractId}'`,
      actionLog.id,
    )
    .limit(PROPOSAL_LIST_LIMIT);
}

// ─── HTML Renderers ───────────────────────────────────────────────────────────

function baseLayout(title: string, content: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} | L9 SEO Bot</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #e2e8f0; line-height: 1.6; }
    .container { max-width: 1200px; margin: 0 auto; padding: 24px; }
    .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 32px; padding-bottom: 16px; border-bottom: 1px solid #334155; }
    .header h1 { font-size: 24px; color: #f8fafc; }
    .nav { display: flex; gap: 16px; }
    .nav a { color: #94a3b8; text-decoration: none; padding: 8px 16px; border-radius: 6px; transition: all 0.2s; }
    .nav a:hover, .nav a.active { color: #f8fafc; background: #1e293b; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; margin-bottom: 32px; }
    .card { background: #1e293b; border-radius: 12px; padding: 20px; border: 1px solid #334155; }
    .card h3 { font-size: 16px; color: #f8fafc; margin-bottom: 8px; }
    .card .metric { font-size: 32px; font-weight: bold; color: #38bdf8; }
    .card .label { font-size: 12px; color: #94a3b8; text-transform: uppercase; letter-spacing: 1px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 600; }
    .badge-good { background: #064e3b; color: #6ee7b7; }
    .badge-warning { background: #78350f; color: #fbbf24; }
    .badge-critical { background: #7f1d1d; color: #fca5a5; }
    .badge-pending { background: #1e3a5f; color: #93c5fd; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 24px; }
    th, td { padding: 12px; text-align: left; border-bottom: 1px solid #334155; }
    th { color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: 1px; }
    td { color: #e2e8f0; }
    .btn { display: inline-block; padding: 8px 16px; border-radius: 6px; font-size: 14px; font-weight: 500; text-decoration: none; cursor: pointer; border: none; transition: all 0.2s; }
    .btn-approve { background: #065f46; color: #6ee7b7; }
    .btn-approve:hover { background: #047857; }
    .btn-reject { background: #7f1d1d; color: #fca5a5; }
    .btn-reject:hover { background: #991b1b; }
    .btn-view { background: #1e3a5f; color: #93c5fd; }
    .btn-view:hover { background: #1e40af; }
    .stat-row { display: flex; gap: 24px; margin-bottom: 24px; }
    .stat { text-align: center; }
    .stat .value { font-size: 28px; font-weight: bold; }
    .stat .label { font-size: 12px; color: #94a3b8; }
    .approval-card { background: #1e293b; border: 1px solid #fbbf24; border-radius: 12px; padding: 20px; margin-bottom: 16px; }
    .options-list { list-style: none; padding: 0; margin: 12px 0; }
    .options-list li { padding: 8px 12px; margin: 4px 0; border-radius: 6px; background: #0f172a; }
    .options-list li.recommended { border: 1px solid #38bdf8; background: #0c4a6e; }
    form { display: inline; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>L9 SEO Bot</h1>
      <div class="nav">
        <a href="/dashboard">Portfolio</a>
        <a href="/dashboard/intelligence">Intelligence</a>
        <a href="/dashboard/approvals">Approvals</a>
        <a href="/health">Health</a>
      </div>
    </div>
    ${content}
  </div>
</body>
</html>`;
}

interface DashboardClientDetailRow {
  id: string;
  name: string;
  domain: string;
  industry: string;
  city?: string | null;
  state?: string | null;
  config?: unknown;
}

interface DashboardClientRow {
  id: string;
  name: string;
  domain: string;
  industry: string;
  city?: string | null;
  state?: string | null;
  avgPosition?: number | null;
  lookedUp: boolean;
  healthRating: string;
  pendingApprovals: number;
}

interface DashboardRankingRow {
  keyword: string;
  position: number | null;
  previousPosition: number | null;
  locationName?: string | null;
}

interface DashboardActionRow {
  action: string;
  description: string;
  riskLevel: string;
  status: string;
  triggeredBy: string;
}

interface DashboardApprovalRow {
  id: string;
  action: string;
  clientDomain: string;
  module: string;
  riskLevel: string;
  reversible?: boolean;
  description: string;
  rationale: string;
  triggeredBy: string;
  aiRecommendation?: string | null;
  aiConfidence?: number | null;
  options?: unknown;
  metadata?: unknown;
}

interface DashboardOptionRow {
  id?: string | number;
  label?: string;
  description?: string;
  recommended?: boolean;
  confidence?: number;
}

/** The spend ledger's day and month, or null when it cannot be read: unknown, not zero. */
function spentToday(): SpendTotals | null {
  try {
    return countedSpend(defaultSpendLedgerDir(), new Date());
  } catch (error: unknown) {
    logger.error({ error: safeErrorMessage(error) }, "Spend ledger could not be read");
    return null;
  }
}

/** Without a search term no ranking, competitor or citation is ever looked up. */
function hasSearchTerms(config: unknown): boolean {
  const terms = (config as { targetKeywords?: unknown } | null)?.targetKeywords;
  return Array.isArray(terms) && terms.length > 0;
}

function renderPortfolio(
  clients: DashboardClientRow[],
  pendingCount: number,
  aiSpend: number,
  spend: SpendTotals | null,
): string {
  const today = spend ? `$${spend.dayUsd.toFixed(2)}` : "unknown";
  const month = spend ? `$${spend.monthUsd.toFixed(2)}` : "unknown";
  const unheard =
    alertChannels().length === 0
      ? `<p>Alerts and the weekly e-mail reach nobody: ${escapeHtml(NO_ALERT_CHANNEL)}.</p>`
      : "";
  const statsHtml = `
    <div class="grid">
      <div class="card">
        <div class="label">Active Clients</div>
        <div class="metric">${clients.length}</div>
      </div>
      <div class="card">
        <div class="label">Pending Approvals</div>
        <div class="metric" style="color: ${pendingCount > 0 ? "#fbbf24" : "#6ee7b7"}">${pendingCount}</div>
      </div>
      <div class="card">
        <div class="label">Paid Calls Today (UTC)</div>
        <div class="metric">${today}</div>
        <div>Counted toward the limits, all clients. This month: ${month}. AI calls alone, today: $${aiSpend.toFixed(2)}.</div>
      </div>
    </div>
    ${unheard}
  `;

  const clientRows = clients
    .map(
      (c) => `
    <tr>
      <td><a href="/dashboard/${encodeURIComponent(c.id)}" class="btn-view" style="text-decoration: none;">${esc(c.name)}</a></td>
      <td>${esc(c.domain)}</td>
      <td>${esc(c.industry)}</td>
      <td>${c.lookedUp ? (c.avgPosition ? `#${c.avgPosition}` : "—") : "not looked up: no search terms"}</td>
      <td><span class="badge badge-${healthBadgeClass(c.healthRating)}">${esc(c.healthRating)}</span></td>
      <td>${c.pendingApprovals > 0 ? `<span class="badge badge-pending">${esc(c.pendingApprovals)} pending</span>` : "—"}</td>
    </tr>
  `,
    )
    .join("");

  const content = `
    ${statsHtml}
    <h2 style="margin-bottom: 16px; color: #f8fafc;">Client Portfolio</h2>
    <table>
      <thead>
        <tr>
          <th>Client</th>
          <th>Domain</th>
          <th>Industry</th>
          <th>Avg Position</th>
          <th>Health</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>${clientRows}</tbody>
    </table>
  `;

  return baseLayout("Portfolio", content);
}

/** Set by registration (src/api/clients/register.ts), which keeps the stored project. */
function renderAnalyticsConflict(config: unknown): string {
  const mapping = (config as { analytics_mapping?: { status?: unknown } } | null | undefined)
    ?.analytics_mapping;
  return mapping?.status === "conflict"
    ? `<p style="color: #fbbf24; margin-bottom: 24px;">The last release sends analytics to another PostHog project than the one stored for this client. The stored one is still used, so visitor numbers may be missing. Correct whichever is wrong.</p>`
    : "";
}

function renderClientDetail(
  client: DashboardClientDetailRow,
  rankings: DashboardRankingRow[],
  actions: DashboardActionRow[],
  engagement: readonly PageSummary[],
  links: readonly LinkObservation[],
): string {
  const rankingRows = rankings
    .slice(0, 10)
    .map(
      (r) => `
    <tr>
      <td>${esc(r.keyword)}</td>
      <td>${esc(placeLabel(storedLocationName(r)))}</td>
      <td>${r.position || "—"}</td>
      <td>${r.previousPosition || "—"}</td>
      <td style="color: ${rankDeltaColor(r.position ?? undefined, r.previousPosition ?? undefined)}">
        ${rankDeltaText(r.position ?? undefined, r.previousPosition ?? undefined)}
      </td>
    </tr>
  `,
    )
    .join("");

  const actionRows = actions
    .slice(0, 10)
    .map(
      (a) => `
    <tr>
      <td>${esc(a.action)}</td>
      <td>${esc(a.description)}</td>
      <td><span class="badge badge-${riskBadgeClass(a.riskLevel)}">${esc(a.riskLevel)}</span></td>
      <td><span class="badge badge-${a.status === "auto_executed" ? "good" : "pending"}">${esc(a.status)}</span></td>
      <td style="font-style: italic; color: #94a3b8; font-size: 12px;">${esc(a.triggeredBy)}</td>
    </tr>
  `,
    )
    .join("");

  const share = (rate: number | null) => (rate === null ? "—" : `${(rate * 100).toFixed(0)}%`);
  const engagementRows = engagement
    .map(
      (p) => `
    <tr>
      <td>${esc(p.pagePath)}</td>
      <td>${esc(p.pageviews)}</td>
      <td>${esc(p.sessions ?? "—")}</td>
      <td>${share(p.exitRateWithoutAction)}</td>
      <td>${esc(p.ctaClicks ?? "—")}</td>
      <td>${esc(p.formAttempts ?? "—")}</td>
    </tr>
  `,
    )
    .join("");

  const seen = links.filter((link) => link.state === "live" || link.state === "lost");
  const linkRows = seen
    .slice(0, 20)
    .map(
      (l) => `
    <tr>
      <td>${esc(l.site)}</td>
      <td>${esc(l.targetPage ?? "any page")}</td>
      <td><span class="badge badge-${l.state === "live" ? "good" : "critical"}">${esc(l.state)}</span></td>
      <td>${esc(l.rel.join(", ") || "plain link")}</td>
      <td>${esc(l.lastSeen?.toISOString().slice(0, 10) ?? "—")}</td>
    </tr>
  `,
    )
    .join("");
  const drafts = links.filter((link) => link.status === "outreach_queued").length;

  const content = `
    <h2 style="margin-bottom: 8px; color: #f8fafc;">${esc(client.name)}</h2>
    <p style="color: #94a3b8; margin-bottom: 24px;">${esc(client.domain)} | ${esc(client.industry)} | ${esc(client.city || "")}, ${esc(client.state || "")}</p>

    ${renderAnalyticsConflict(client.config)}

    <h3 style="margin-bottom: 12px; color: #f8fafc;">Rankings (Last 7 Days)</h3>
    <table>
      <thead><tr><th>Keyword</th><th>Searched from</th><th>Position</th><th>Previous</th><th>Change</th></tr></thead>
      <tbody>${rankingRows || '<tr><td colspan="4" style="color: #94a3b8;">No ranking data yet</td></tr>'}</tbody>
    </table>

    <h3 style="margin-bottom: 12px; color: #f8fafc;">Actions (Last 7 Days)</h3>
    <table>
      <thead><tr><th>Action</th><th>Description</th><th>Risk</th><th>Status</th><th>Triggered By</th></tr></thead>
      <tbody>${actionRows || '<tr><td colspan="5" style="color: #94a3b8;">No actions yet</td></tr>'}</tbody>
    </table>

    <h3 style="margin-bottom: 12px; color: #f8fafc;">What Visitors Did (Last 28 Days)</h3>
    <table>
      <thead><tr><th>Page</th><th>Views</th><th>Visits</th><th>Left without an action</th><th>CTA clicks</th><th>Form attempts</th></tr></thead>
      <tbody>${engagementRows || '<tr><td colspan="6" style="color: #94a3b8;">No day has been read yet</td></tr>'}</tbody>
    </table>

    <h3 style="margin-bottom: 12px; color: #f8fafc;">Links From Other Sites</h3>
    <p style="color: #94a3b8; font-size: 13px;">Seen on the other site's page. ${drafts} outreach draft(s) prepared; SEO-Bot sends none.</p>
    <table>
      <thead><tr><th>Site</th><th>Links to</th><th>State</th><th>Given as</th><th>Last seen</th></tr></thead>
      <tbody>${linkRows || '<tr><td colspan="5" style="color: #94a3b8;">No link has been seen yet</td></tr>'}</tbody>
    </table>
  `;

  return baseLayout(client.name, content);
}

interface IntelligencePageData {
  opportunities: PanelResult;
  decisions: PanelResult;
  pending: PanelResult;
  outcomes: PanelResult;
  freshness: { rows: RefreshAgeRow[]; error: string | null };
}

/** A snapshot is stale past 12 hours; that and the error case are the panel's three states. */
const FRESHNESS_STALE_MINUTES = 720;

/**
 * The snapshot-age panel. Extracted from a nested ternary so each of the three
 * states — unavailable, nothing refreshed yet, ages — is one readable branch
 * (typescript:S3358).
 */
function renderFreshness(freshness: { rows: RefreshAgeRow[]; error: string | null }): string {
  if (freshness.error) {
    return `<p style="color: #fca5a5;">Snapshot freshness unavailable: ${esc(freshness.error)}</p>`;
  }
  if (freshness.rows.length === 0) {
    return `<p style="color: #94a3b8;">No materialized snapshot has been refreshed yet.</p>`;
  }
  const ages = freshness.rows
    .map((row) => {
      const fresh = row.status === "ok" && row.ageMinutes < FRESHNESS_STALE_MINUTES;
      return (
        `<span style="color: ${fresh ? "#94a3b8" : "#fbbf24"}">` +
        `${esc(row.viewName.replace("reporting.", ""))} ${esc(row.ageMinutes)}m</span>`
      );
    })
    .join(" · ");
  return `<p style="color: #94a3b8; font-size: 13px;">Snapshot age: ${ages}</p>`;
}

function verdictBadgeClass(verdict: unknown): string {
  if (verdict === "improved") return "good";
  if (verdict === "declined") return "critical";
  return "warning";
}

function decisionBadgeClass(decision: unknown): string {
  if (decision === "propose_action") return "good";
  if (decision === "escalate_to_operator") return "critical";
  return "pending";
}

/** Fixed-precision, or an em dash. `null` must not render as "null". */
function num(value: unknown, digits = 2): string {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return "—";
  return parsed.toFixed(digits);
}

/**
 * A panel's body, or the reason it has none.
 *
 * `columns` is the colspan for the empty/error row, so a failed panel does not
 * collapse the table it sits in.
 */
function panelBody(result: PanelResult, columns: number, rows: string): string {
  if (result.error) {
    return `<tr><td colspan="${columns}" style="color: #fca5a5;">Unavailable: ${esc(result.error)}</td></tr>`;
  }
  return rows || `<tr><td colspan="${columns}" style="color: #94a3b8;">Nothing yet.</td></tr>`;
}

/**
 * The operator's answer to "what did the bot do this week, and did it work?"
 *
 * EVERY interpolated value goes through `esc`. `title`, `description`,
 * `rationale`, `hypothesis` and `learnings` are model-authored free text that
 * quotes evidence the bot read — a client registered with a `<script>` name, or
 * a keyword containing one, reaches this page through them.
 */
function renderIntelligence(data: IntelligencePageData): string {
  const freshnessHtml = renderFreshness(data.freshness);

  const opportunityRows = data.opportunities.rows
    .map(
      (row) => `
    <tr>
      <td>${esc(row.client_name)}</td>
      <td>${esc(row.title)}</td>
      <td>${esc(row.target_url ?? row.target_keyword ?? "—")}</td>
      <td>${num(row.score)}</td>
      <td><span class="badge badge-${row.status === "actioned" ? "pending" : "warning"}">${esc(row.status)}</span></td>
    </tr>`,
    )
    .join("");

  const decisionRows = data.decisions.rows
    .map(
      (row) => `
    <tr>
      <td>${esc(row.client_name)}</td>
      <td><span class="badge badge-${decisionBadgeClass(row.decision)}">${esc(row.decision)}</span></td>
      <td>${esc(row.opportunity_title ?? row.decision_type)}</td>
      <td style="color: #94a3b8; font-size: 13px;">${esc(row.rationale)}</td>
      <td>${esc(row.created_at)}</td>
    </tr>`,
    )
    .join("");

  const pendingRows = data.pending.rows
    .map(
      (row) => `
    <tr>
      <td>${esc(row.client_name)}</td>
      <td>${esc(row.target_metric)}</td>
      <td>${esc(row.entity_id)}</td>
      <td style="color: #94a3b8; font-size: 13px;">${esc(row.hypothesis)}</td>
      <td>${esc(row.days_remaining)}d</td>
    </tr>`,
    )
    .join("");

  const outcomeRows = data.outcomes.rows
    .map(
      (row) => `
    <tr>
      <td>${esc(row.client_name)}</td>
      <td><span class="badge badge-${verdictBadgeClass(row.verdict)}">${esc(row.verdict ?? row.status)}</span></td>
      <td>${esc(row.target_metric)}</td>
      <td>${num(row.baseline)} → ${num(row.measured)}</td>
      <td style="color: #94a3b8; font-size: 13px;">${esc(row.learnings)}</td>
    </tr>`,
    )
    .join("");

  const content = `
    <h2 style="margin-bottom: 4px; color: #f8fafc;">Intelligence</h2>
    ${freshnessHtml}

    <h3 style="margin: 24px 0 12px; color: #f8fafc;">Open work, highest score first</h3>
    <table>
      <thead><tr><th>Client</th><th>Opportunity</th><th>Target</th><th>Score</th><th>Status</th></tr></thead>
      <tbody>${panelBody(data.opportunities, 5, opportunityRows)}</tbody>
    </table>

    <h3 style="margin: 24px 0 12px; color: #f8fafc;">Decisions, last 7 days</h3>
    <table>
      <thead><tr><th>Client</th><th>Decision</th><th>About</th><th>Rationale</th><th>When</th></tr></thead>
      <tbody>${panelBody(data.decisions, 5, decisionRows)}</tbody>
    </table>

    <h3 style="margin: 24px 0 12px; color: #f8fafc;">Awaiting measurement</h3>
    <table>
      <thead><tr><th>Client</th><th>Metric</th><th>Entity</th><th>Hypothesis</th><th>Remaining</th></tr></thead>
      <tbody>${panelBody(data.pending, 5, pendingRows)}</tbody>
    </table>

    <h3 style="margin: 24px 0 12px; color: #f8fafc;">Did it work?</h3>
    <table>
      <thead><tr><th>Client</th><th>Verdict</th><th>Metric</th><th>Before → After</th><th>Learning</th></tr></thead>
      <tbody>${panelBody(data.outcomes, 5, outcomeRows)}</tbody>
    </table>
  `;

  return baseLayout("Intelligence", content);
}

/**
 * The metadata of a proposal-only record (`metadata.proposalOnly`: surpass plans,
 * and site changes the intelligence plane proposes), or null for any other row. Nothing applies such a record: SEO-Bot has no site write
 * path, and the change itself is Website-Bot's (AGENTS §9).
 */
function proposalOnlyMetadata(metadata: unknown): Record<string, unknown> | null {
  if (metadata === null || typeof metadata !== "object") return null;
  const record = metadata as Record<string, unknown>;
  return record.proposalOnly === true ? record : null;
}

/** What a proposal is about: its target and value. All of it is LLM/DB text. */
function renderProposalTarget(proposal: Record<string, unknown>): string {
  const branch = proposal.sourceBranch ? ` @ ${esc(proposal.sourceBranch)}` : "";
  const rows: Array<[label: string, html: string]> = [
    ["Page", esc(proposal.clientUrl) || "not recorded"],
    [
      "Target repo",
      proposal.targetRepo ? `${esc(proposal.targetRepo)}${branch}` : "not configured",
    ],
    ["Target path", esc(proposal.targetPath) || "not recorded"],
    ["Proposed value", esc(proposal.proposedValue) || "none stated — see the description"],
  ];
  return rows
    .map(
      ([label, html]) =>
        `<p style="margin: 8px 0; color: #94a3b8;"><strong>${label}:</strong> ${html}</p>`,
    )
    .join("");
}

/** The one control of a proposal-only record: it joins the list Website-Bot can import. */
function renderAcceptForm(actionId: string): string {
  return `
          <form method="POST" action="/dashboard/approve/${encodeURIComponent(actionId)}">
            <button type="submit" class="btn btn-approve">Accept for the next release</button>
          </form>`;
}

/** An action held for approval that carries no options still needs one way to approve it. */
function renderApproveForm(actionId: string): string {
  return `
          <form method="POST" action="/dashboard/approve/${encodeURIComponent(actionId)}">
            <button type="submit" class="btn btn-approve">Approve</button>
          </form>`;
}

/** Actions addressed to a third party. SEO-Bot has no code that sends or submits one. */
const THIRD_PARTY_ACTIONS: ReadonlySet<string> = new Set([
  "outreach_email_send",
  "guest_post_pitch",
  "haro_response",
  "directory_submission",
  "citation_submission",
  "content_syndication",
  "social_post_publish",
]);

/**
 * The follow-up job of an intelligence proposal, or null. Only that plane's rows
 * have one (`triggeredBy` is `intelligence:<opportunity type>:<fingerprint>`), and
 * its lifecycle sweep queues it after approval. Every other row, surpass plans
 * included, queues nothing.
 */
function followUpOf(row: DashboardApprovalRow): { template: PlanTemplate; queued: boolean } | null {
  const [origin, opportunityType] = String(row.triggeredBy ?? "").split(":");
  if (origin !== "intelligence" || !opportunityType) return null;
  const template = planTemplateFor(opportunityType as OpportunityType);
  if (!template?.followUpJob) return null;
  const metadata = row.metadata as { follow_up?: { status?: unknown } } | null | undefined;
  // "covered": a run already queued for this client serves this proposal too.
  const status = metadata?.follow_up?.status;
  return { template, queued: status === "queued" || status === "covered" };
}

/** What pressing the approve or accept button does, and what it does not. */
function renderApprovalNotice(
  row: DashboardApprovalRow,
  isProposal: boolean,
  followUp: ReturnType<typeof followUpOf>,
): string {
  let effect: string;
  if (isProposal) {
    effect =
      "Website-Bot can import accepted proposals. Nothing changes on the site until you edit the site specification and release it. SEO-Bot measures the result after a production release that names this proposal.";
  } else if (THIRD_PARTY_ACTIONS.has(row.action)) {
    effect =
      "Approving records your approval. SEO-Bot sends no message and submits nothing to a third party itself.";
  } else {
    effect = "Approving records your approval. SEO-Bot does not carry out this action itself.";
  }

  let job = "";
  if (followUp) {
    const { template, queued } = followUp;
    const name = `<code>${esc(template.followUpJob)}</code>`;
    const work = template.isOutreach
      ? "It drafts pitches and sends none"
      : "It is analysis work and changes no site";
    const cost = template.requiresLlm ? "; it can use paid providers" : "";
    job = queued
      ? ` Its follow-up job, ${name}, was already queued when this was proposed.`
      : ` It also lets SEO-Bot queue the follow-up job ${name}, when the intelligence rollout settings allow it. ${work}${cost}.`;
  }
  return `
        <p style="margin: 12px 0; color: #93c5fd;">${effect}${job}</p>`;
}

/** Page and keyword of a proposal, for a list row. All of it is LLM/DB text. */
function renderTargetCell(metadata: unknown): string {
  const target = (metadata ?? {}) as Record<string, unknown>;
  return (
    [target.clientUrl ?? target.target_url, target.keyword ?? target.target_keyword]
      .filter(Boolean)
      .map(esc)
      .join("<br>") || "—"
  );
}

const instant = (value: unknown): string =>
  value instanceof Date ? value.toISOString().slice(0, 16).replace("T", " ") : "—";

function listFull(rows: readonly unknown[]): string {
  return rows.length >= PROPOSAL_LIST_LIMIT
    ? `<p style="color: #fbbf24;">Only the first ${PROPOSAL_LIST_LIMIT} are shown.</p>`
    : "";
}

/** Why Website-Bot cannot import an accepted proposal, or nothing when it can. */
function renderImportProblem(row: WaitingRow): string {
  const reason = row.canonicalId
    ? unsealableReason(row, row.canonicalId)
    : "its client has no Website-Bot registration";
  return reason
    ? `<p style="color: #fca5a5; font-size: 13px;">Website-Bot cannot import this: ${esc(reason)}.</p>`
    : "";
}

function renderWaiting(rows: WaitingRow[]): string {
  const body = rows
    .map(
      (row) => `
    <tr>
      <td>${esc(row.domain)}</td>
      <td>${esc(row.action)}</td>
      <td>${esc(row.description)}${renderImportProblem(row)}</td>
      <td>${renderTargetCell(row.metadata)}</td>
      <td>${instant(row.approvedAt)}</td>
      <td>
        <form method="POST" action="/dashboard/withdraw-acceptance/${encodeURIComponent(row.id)}">
          <button type="submit" class="btn btn-reject">Withdraw acceptance</button>
        </form>
      </td>
    </tr>`,
    )
    .join("");
  return `
    <h2 style="margin: 32px 0 16px; color: #f8fafc;">Accepted, waiting for release (${rows.length})</h2>
    ${listFull(rows)}
    <table>
      <thead><tr><th>Client</th><th>Action</th><th>Proposal</th><th>Target</th><th>Accepted (UTC)</th><th></th></tr></thead>
      <tbody>${body || '<tr><td colspan="6" style="color: #94a3b8;">Nothing is waiting.</td></tr>'}</tbody>
    </table>`;
}

const RELEASE_LABELS: Readonly<Record<string, string>> = {
  no_baseline: "No earlier release to compare the page with",
  operator_declared: "The page content cannot show this change",
  page_not_in_release: "This release has no such page",
  last_release_not_earlier:
    "The last recorded release went live no earlier, so the page was not compared",
};

function renderReleaseLabel(label: unknown): string {
  if (typeof label !== "string") return "The page changed";
  const meaning = RELEASE_LABELS[label];
  return `<span class="badge badge-warning">${esc(label)}</span>${meaning ? `<br>${esc(meaning)}` : ""}`;
}

function measurementState(row: ReleasedRow): string {
  if (row.experimentStatus === "measuring") return `until ${instant(row.measurementEnd)}`;
  if (row.experimentStatus) return `stopped: ${esc(row.experimentStatus)}`;
  return row.executedAt ? "recorded; nothing to measure" : "starts at the next sweep";
}

/**
 * One group per release. A withdrawal is about the release, so there is one button
 * for all the proposals it carried.
 */
function renderReleased(rows: ReleasedRow[]): string {
  const groups = new Map<string, { contractId: string; releasedAt: string; rows: ReleasedRow[] }>();
  for (const row of rows) {
    const { release } = row.metadata as {
      release?: { contractId?: unknown; releasedAt?: unknown };
    };
    const contractId = String(release?.contractId ?? "not recorded");
    // A malformed stamp names no release, so it stands alone.
    const key = typeof release?.contractId === "string" ? contractId : row.id;
    const group = groups.get(key) ?? {
      contractId,
      releasedAt: String(release?.releasedAt ?? "not recorded"),
      rows: [],
    };
    group.rows.push(row);
    groups.set(key, group);
  }
  const cards = [...groups.values()]
    .map(
      (group) => `
    <div class="card" style="margin-bottom: 16px;">
      <h3>Release ${esc(group.contractId)}</h3>
      <p style="color: #94a3b8; margin-bottom: 8px;">Live since ${esc(group.releasedAt)}</p>
      <table>
        <thead><tr><th>Client</th><th>Action</th><th>Proposal</th><th>Target</th><th>Evidence</th><th>Measurement (UTC)</th></tr></thead>
        <tbody>${group.rows
          .map(
            (row) => `
          <tr>
            <td>${esc(row.clientDomain)}</td>
            <td>${esc(row.action)}</td>
            <td>${esc(row.description)}</td>
            <td>${renderTargetCell(row.metadata)}</td>
            <td>${renderReleaseLabel((row.metadata as { release_label?: unknown }).release_label)}</td>
            <td>${measurementState(row)}</td>
          </tr>`,
          )
          .join("")}</tbody>
      </table>
      <form method="POST" action="/dashboard/withdraw-release/${encodeURIComponent(group.rows[0].id)}">
        <button type="submit" class="btn btn-reject">Release withdrawn</button>
      </form>
      <p style="color: #94a3b8; font-size: 13px; margin-top: 8px;">Use this after rolling the site back. It stops the measurement of every proposal in this release and returns them to the waiting list. If the rollback also undid later releases, press it for each of them.</p>
    </div>`,
    )
    .join("");
  return `
    <h2 style="margin: 32px 0 16px; color: #f8fafc;">Released, being measured (${rows.length})</h2>
    ${listFull(rows)}
    ${cards || '<p style="color: #94a3b8;">Nothing is being measured.</p>'}`;
}

function renderApprovals(
  pending: DashboardApprovalRow[],
  waiting: WaitingRow[],
  released: ReleasedRow[],
): string {
  const approvalCards = pending
    .map((a) => {
      let options: DashboardOptionRow[] = [];
      try {
        const parsed = typeof a.options === "string" ? JSON.parse(a.options) : a.options;
        if (Array.isArray(parsed)) options = parsed;
      } catch {
        options = [];
      }
      const optionsHtml =
        options.length > 0
          ? `
      <ul class="options-list">
        ${options
          .map(
            (o: DashboardOptionRow) => `
          <li class="${o.recommended ? "recommended" : ""}">
            <strong>${esc(String(o.id ?? "").toUpperCase())})</strong> ${esc(o.label)} — ${esc(o.description)}
            ${o.recommended ? '<span class="badge badge-good" style="margin-left: 8px;">AI Recommended</span>' : ""}
            <span style="float: right; color: #94a3b8;">${((Number(o.confidence) || 0) * 100).toFixed(0)}% confidence</span>
          </li>
        `,
          )
          .join("")}
      </ul>
    `
          : "";
      const proposal = proposalOnlyMetadata(a.metadata);
      const followUp = followUpOf(a);

      return `
      <div class="approval-card">
        <div style="display: flex; justify-content: space-between; align-items: start;">
          <div>
            <h3 style="color: #fbbf24;">${esc(a.action)}</h3>
            <p style="color: #94a3b8; font-size: 12px;">${esc(a.clientDomain)} | ${esc(a.module)} | ${esc(a.riskLevel)} risk${a.reversible ? "" : " | IRREVERSIBLE"}</p>
          </div>
          <span class="badge badge-${riskBadgeClass(a.riskLevel)}">${esc(a.riskLevel)}</span>
        </div>
        <p style="margin: 12px 0;">${esc(a.description)}</p>
        ${proposal ? renderProposalTarget(proposal) : ""}
        <p style="margin: 8px 0; color: #94a3b8;"><strong>Rationale:</strong> ${esc(a.rationale)}</p>
        <p style="margin: 8px 0; color: #94a3b8;"><strong>Triggered by:</strong> ${esc(a.triggeredBy)}</p>
        ${a.aiRecommendation ? `<p style="margin: 8px 0; color: #38bdf8;"><strong>AI Recommendation:</strong> ${esc(a.aiRecommendation)} (${((Number(a.aiConfidence) || 0) * 100).toFixed(0)}% confidence)</p>` : ""}
        ${optionsHtml}
        ${renderApprovalNotice(a, proposal !== null, followUp)}
        <div style="margin-top: 16px; display: flex; gap: 8px;">
          ${proposal ? renderAcceptForm(a.id) : ""}
          ${!proposal && options.length === 0 ? renderApproveForm(a.id) : ""}
          ${options
            .map(
              (o: DashboardOptionRow) => `
            <form method="POST" action="/dashboard/approve/${encodeURIComponent(a.id)}">
              <input type="hidden" name="option" value="${esc(o.id)}">
              <button type="submit" class="btn ${o.recommended ? "btn-approve" : "btn-view"}">
                Approve ${esc(String(o.id ?? "").toUpperCase())}${o.recommended ? " (Recommended)" : ""}
              </button>
            </form>
          `,
            )
            .join("")}
          <form method="POST" action="/dashboard/reject/${encodeURIComponent(a.id)}">
            <button type="submit" class="btn btn-reject">Reject</button>
          </form>
        </div>
      </div>
    `;
    })
    .join("");

  const allClear = `
      <div class="card" style="text-align: center; padding: 40px;">
        <p style="color: #6ee7b7; font-size: 18px;">All clear — no pending approvals.</p>
      </div>`;
  const content = `
    <h2 style="margin-bottom: 16px; color: #f8fafc;">Pending Approvals (${pending.length})</h2>
    ${approvalCards || allClear}
    ${renderWaiting(waiting)}
    ${renderReleased(released)}
  `;

  return baseLayout("Approvals", content);
}
