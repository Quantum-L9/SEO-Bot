/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Weekly Report Generator (not in use: no job calls it)
 *
 * The weekly e-mail that is sent is `src/reporting/outcome-email.ts`. This one is kept
 * and is not to be scheduled as it is.
 *
 * Generates and delivers comprehensive weekly SEO reports:
 * - TO: Domain owner (per-client config)
 * - CC: Agency operator (OPERATOR_CC_EMAIL from env)
 * - Includes: actions taken, rationale, competitor triggers, pending approvals
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { and, desc, eq, gte, or, sql } from "drizzle-orm";
import nodemailer from "nodemailer";
import { getConfig } from "../core/config.js";
import { getDb, schema } from "../core/database/index.js";
import { createModuleLogger } from "../core/logger.js";
import type { VitalRating } from "../modules/web-vitals/assessment.js";
import { type HeadlineVitals, headlineVitals } from "../modules/web-vitals/headline.js";
import { placeLabel, primaryMarketRows, storedLocationName } from "./search-markets.js";

const logger = createModuleLogger("weekly-report");

// ─── Report Data Structures ───────────────────────────────────────────────────

interface WeeklyReportData {
  client: {
    name: string;
    domain: string;
    ownerEmail: string;
  };
  period: { from: Date; to: Date };
  rankings: {
    improved: Array<{ keyword: string; from: number; to: number }>;
    declined: Array<{ keyword: string; from: number; to: number }>;
    stable: number;
    avgPosition: number;
    /** Where these positions were read. Null when nothing was checked. */
    location: string | null;
  };
  /** Null when no reading of the last two weeks can stand for the site. */
  vitals: HeadlineVitals | null;
  actionsExecuted: Array<{
    action: string;
    description: string;
    rationale: string;
    triggeredBy: string;
    riskLevel: string;
    result: string;
  }>;
  pendingApprovals: Array<{
    id: string;
    action: string;
    description: string;
    options: Array<{
      label: string;
      recommended: boolean;
      confidence: number;
    }>;
    aiRecommendation: string;
  }>;
  competitorIntel: {
    topCompetitor: string;
    theirActions: string[];
    ourResponse: string;
  };
  linkBuilding: {
    prospectsDiscovered: number;
    /** Pitches written and stored. Nothing in this repo sends them. */
    outreachDrafted: number;
    linksAcquired: number;
    pendingResponses: number;
  };
  aeo: {
    queriesChecked: number;
    citationRate: number;
    newCitations: number;
  };
  tokenUsage: {
    totalSpent: number;
    budgetRemaining: number;
    callsMade: number;
  };
  behaviorInsights: Array<{
    insight: string;
    severity: string;
    recommendation: string;
  }>;
}

// ─── Data Collection ──────────────────────────────────────────────────────────

export async function collectWeeklyData(clientId: string): Promise<WeeklyReportData | null> {
  const db = getDb();
  const oneWeekAgo = new Date(Date.now() - 7 * 86400000);
  const now = new Date();

  // Get client
  const [client] = await db
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);

  if (!client) return null;

  const clientConfig = (client.config as { ownerEmail?: string; dailyTokenBudget?: number }) || {};

  // Rankings, of the client's primary market only: positions of two places have no
  // common average, and a keyword would be counted once per place.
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

  const improved = rankings
    .filter((r) => r.previousPosition && r.position && r.position < r.previousPosition)
    .map((r) => ({ keyword: r.keyword, from: r.previousPosition ?? 0, to: r.position ?? 0 }));

  const declined = rankings
    .filter((r) => r.previousPosition && r.position && r.position > r.previousPosition)
    .map((r) => ({ keyword: r.keyword, from: r.previousPosition ?? 0, to: r.position ?? 0 }));

  const positions = rankings.filter((r) => r.position).map((r) => r.position ?? 0);
  const avgPosition =
    positions.length > 0 ? positions.reduce((a, b) => a + b, 0) / positions.length : 0;

  // Vitals
  const vitals = await headlineVitals(clientId);

  // Actions executed this week, and approved changes a release shipped this week.
  // The release stamp is required: older rows had `executed_at` set on approval.
  const actions = await db
    .select()
    .from(schema.actionLog)
    .where(
      and(
        eq(schema.actionLog.clientId, clientId),
        or(
          and(
            eq(schema.actionLog.status, "auto_executed"),
            gte(schema.actionLog.createdAt, oneWeekAgo),
          ),
          and(
            eq(schema.actionLog.status, "approved"),
            gte(schema.actionLog.executedAt, oneWeekAgo),
            sql`jsonb_typeof(${schema.actionLog.metadata} -> 'release') = 'object'`,
          ),
        ),
      ),
    )
    .orderBy(desc(schema.actionLog.createdAt));

  // Pending approvals
  const pending = await db
    .select()
    .from(schema.actionLog)
    .where(
      and(eq(schema.actionLog.clientId, clientId), eq(schema.actionLog.status, "pending_approval")),
    )
    .orderBy(desc(schema.actionLog.createdAt));

  // Link building
  const prospects = await db
    .select()
    .from(schema.linkProspects)
    .where(
      and(
        eq(schema.linkProspects.clientId, clientId),
        gte(schema.linkProspects.createdAt, oneWeekAgo),
      ),
    );

  // AEO citations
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
    citations.length > 0 ? (citations.filter((c) => c.cited).length / citations.length) * 100 : 0;

  // Token usage
  const tokenResult = await db
    .select({
      total: sql<number>`COALESCE(SUM(cost), 0)`,
      calls: sql<number>`COUNT(*)`,
    })
    .from(schema.llmUsage)
    .where(and(eq(schema.llmUsage.clientId, clientId), gte(schema.llmUsage.timestamp, oneWeekAgo)));

  return {
    client: {
      name: client.name,
      domain: client.domain,
      ownerEmail: clientConfig.ownerEmail || "",
    },
    period: { from: oneWeekAgo, to: now },
    rankings: {
      improved,
      declined,
      stable: rankings.length - improved.length - declined.length,
      avgPosition: Math.round(avgPosition * 10) / 10,
      location: rankings[0] ? storedLocationName(rankings[0]) : null,
    },
    vitals,
    actionsExecuted: actions.map((a) => ({
      action: a.action,
      description: a.description,
      rationale: a.rationale,
      triggeredBy: a.triggeredBy,
      riskLevel: a.riskLevel,
      result: a.status === "approved" ? "Released by Website-Bot" : "Completed",
    })),
    pendingApprovals: pending.map((p) => ({
      id: p.id,
      action: p.action,
      description: p.description,
      // jsonb: already an array. Rows written before logAction stopped
      // stringifying hold a JSON string instead.
      options: typeof p.options === "string" ? JSON.parse(p.options) : (p.options ?? []),
      aiRecommendation: p.aiRecommendation || "",
    })),
    competitorIntel: {
      topCompetitor: "See gap analyses",
      theirActions: [],
      ourResponse: "",
    },
    linkBuilding: {
      prospectsDiscovered: prospects.length,
      outreachDrafted: prospects.filter((p) => p.status === "outreach_queued").length,
      // Seen on the other site's page, never inferred from what became of a draft.
      linksAcquired: prospects.filter((p) => p.linkState === "live").length,
      pendingResponses: prospects.filter((p) => p.status === "awaiting_response").length,
    },
    aeo: {
      queriesChecked: citations.length,
      citationRate,
      newCitations: citations.filter((c) => c.cited).length,
    },
    tokenUsage: {
      totalSpent: tokenResult[0]?.total || 0,
      budgetRemaining: (clientConfig.dailyTokenBudget || 2.0) * 7 - (tokenResult[0]?.total || 0),
      callsMade: tokenResult[0]?.calls || 0,
    },
    behaviorInsights: [],
  };
}

// ─── HTML Report Template ─────────────────────────────────────────────────────

// Extracted from an inline nested ternary so the risk→color mapping is a single
// statement (keeps the report template literal flat).
function riskColor(level: unknown): string {
  if (level === "low") return "#d4edda";
  if (level === "medium") return "#fff3cd";
  return "#f8d7da";
}

const RATING_TEXT: Record<VitalRating, string> = {
  good: "good",
  needs_improvement: "needs improvement",
  poor: "poor",
  not_assessed: "not measured",
};

/** The site's vitals, naming whose they are: a lab run is not what visitors had. */
export function vitalsTable(vitals: HeadlineVitals | null): string {
  if (!vitals) return "<p>Not measured in the last two weeks.</p>";
  const basis =
    vitals.source === "psi"
      ? `one lab test of the home page (${vitals.device})`
      : `real visits to the whole site (${vitals.device}, ${vitals.source === "rum" ? "this site's own measurements" : "Chrome users"})`;
  const row = (
    name: string,
    metric: { value: number | null; rating: VitalRating },
    text: string,
  ) => `
      <tr>
        <td style="padding: 8px;"><strong>${name}</strong></td>
        <td style="padding: 8px;">${metric.value === null ? "N/A" : text}</td>
        <td style="padding: 8px;">${RATING_TEXT[metric.rating]}</td>
      </tr>`;
  return `<table style="width: 100%; border-collapse: collapse;">${row(
    "LCP",
    vitals.lcp,
    `${((vitals.lcp.value ?? 0) / 1000).toFixed(1)}s`,
  )}${row("CLS", vitals.cls, (vitals.cls.value ?? 0).toFixed(3))}${row(
    "INP",
    vitals.inp,
    `${(vitals.inp.value ?? 0).toFixed(0)}ms`,
  )}
    </table>
    <p style="margin: 8px 0 0 0; font-size: 13px; color: #666;">From ${basis}.</p>`;
}

function generateHtmlReport(data: WeeklyReportData): string {
  const {
    client,
    period,
    rankings,
    vitals,
    actionsExecuted,
    pendingApprovals,
    linkBuilding,
    aeo,
    tokenUsage,
    behaviorInsights,
  } = data;

  const formatDate = (d: Date) =>
    d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

  const actionsHtml =
    actionsExecuted.length > 0
      ? actionsExecuted
          .map(
            (a) => `
      <tr>
        <td style="padding: 8px; border-bottom: 1px solid #eee;">${a.action}</td>
        <td style="padding: 8px; border-bottom: 1px solid #eee;">${a.description}</td>
        <td style="padding: 8px; border-bottom: 1px solid #eee;">${a.rationale}</td>
        <td style="padding: 8px; border-bottom: 1px solid #eee; font-style: italic; color: #666;">${a.triggeredBy}</td>
        <td style="padding: 8px; border-bottom: 1px solid #eee;"><span style="background: ${riskColor(a.riskLevel)}; padding: 2px 8px; border-radius: 4px;">${a.riskLevel}</span></td>
        <td style="padding: 8px; border-bottom: 1px solid #eee;">${a.result}</td>
      </tr>
    `,
          )
          .join("")
      : '<tr><td colspan="6" style="padding: 8px; text-align: center; color: #999;">No actions executed this week</td></tr>';

  const pendingHtml =
    pendingApprovals.length > 0
      ? pendingApprovals
          .map(
            (p) => `
      <div style="background: #fff3cd; border: 1px solid #ffc107; border-radius: 8px; padding: 16px; margin-bottom: 12px;">
        <h4 style="margin: 0 0 8px 0;">${p.action}</h4>
        <p style="margin: 0 0 8px 0;">${p.description}</p>
        ${
          p.options.length > 0
            ? `
          <p style="font-weight: bold; margin: 8px 0 4px 0;">Options:</p>
          <ul style="margin: 0; padding-left: 20px;">
            ${p.options.map((o) => `<li>${o.recommended ? "<strong>" : ""}${o.label} (confidence: ${(o.confidence * 100).toFixed(0)}%)${o.recommended ? " ← AI Recommended</strong>" : ""}</li>`).join("")}
          </ul>
        `
            : ""
        }
        ${p.aiRecommendation ? `<p style="margin: 8px 0 0 0; color: #856404;"><strong>AI Recommendation:</strong> ${p.aiRecommendation}</p>` : ""}
        <p style="margin: 8px 0 0 0; font-size: 12px; color: #666;">Reply to this email with the option letter to approve, or "reject" to decline.</p>
      </div>
    `,
          )
          .join("")
      : '<p style="color: #28a745;">No pending approvals — all clear.</p>';

  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; color: #333;">

  <!-- Header -->
  <div style="background: linear-gradient(135deg, #1a237e, #283593); color: white; padding: 24px; border-radius: 12px; margin-bottom: 24px;">
    <h1 style="margin: 0; font-size: 24px;">Weekly SEO Report</h1>
    <p style="margin: 8px 0 0 0; opacity: 0.9;">${client.domain} | ${formatDate(period.from)} – ${formatDate(period.to)}</p>
  </div>

  <!-- Rankings Summary -->
  <div style="background: #f8f9fa; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
    <h2 style="margin: 0 0 12px 0; font-size: 18px;">Rankings${rankings.location ? ` in ${placeLabel(rankings.location)}` : ""}</h2>
    <div style="display: flex; gap: 20px;">
      <div style="text-align: center;">
        <div style="font-size: 28px; font-weight: bold; color: #28a745;">${rankings.improved.length}</div>
        <div style="font-size: 12px; color: #666;">Improved</div>
      </div>
      <div style="text-align: center;">
        <div style="font-size: 28px; font-weight: bold; color: #dc3545;">${rankings.declined.length}</div>
        <div style="font-size: 12px; color: #666;">Declined</div>
      </div>
      <div style="text-align: center;">
        <div style="font-size: 28px; font-weight: bold; color: #6c757d;">${rankings.stable}</div>
        <div style="font-size: 12px; color: #666;">Stable</div>
      </div>
      <div style="text-align: center;">
        <div style="font-size: 28px; font-weight: bold; color: #007bff;">${rankings.avgPosition}</div>
        <div style="font-size: 12px; color: #666;">Avg Position</div>
      </div>
    </div>
    ${
      rankings.improved.length > 0
        ? `
      <p style="margin: 12px 0 4px 0; font-weight: bold; color: #28a745;">Top Movers:</p>
      <ul style="margin: 0; padding-left: 20px;">
        ${rankings.improved
          .slice(0, 5)
          .map((r) => `<li>"${r.keyword}" — moved from #${r.from} to #${r.to}</li>`)
          .join("")}
      </ul>
    `
        : ""
    }
  </div>

  <!-- Web Vitals -->
  <div style="background: #f8f9fa; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
    <h2 style="margin: 0 0 12px 0; font-size: 18px;">Core Web Vitals</h2>
    ${vitalsTable(vitals)}
  </div>

  <!-- Actions Taken -->
  <div style="margin-bottom: 20px;">
    <h2 style="font-size: 18px;">Actions Taken This Week</h2>
    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
      <thead>
        <tr style="background: #e9ecef;">
          <th style="padding: 8px; text-align: left;">Action</th>
          <th style="padding: 8px; text-align: left;">What</th>
          <th style="padding: 8px; text-align: left;">Why</th>
          <th style="padding: 8px; text-align: left;">Triggered By</th>
          <th style="padding: 8px; text-align: left;">Risk</th>
          <th style="padding: 8px; text-align: left;">Result</th>
        </tr>
      </thead>
      <tbody>
        ${actionsHtml}
      </tbody>
    </table>
  </div>

  <!-- Pending Approvals -->
  <div style="margin-bottom: 20px;">
    <h2 style="font-size: 18px;">Pending Approvals</h2>
    ${pendingHtml}
  </div>

  <!-- Link Building -->
  <div style="background: #f8f9fa; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
    <h2 style="margin: 0 0 12px 0; font-size: 18px;">Link Building</h2>
    <p>Prospects discovered: <strong>${linkBuilding.prospectsDiscovered}</strong> | Outreach drafted (not sent): <strong>${linkBuilding.outreachDrafted}</strong> | Links acquired: <strong>${linkBuilding.linksAcquired}</strong> | Awaiting response: <strong>${linkBuilding.pendingResponses}</strong></p>
  </div>

  <!-- AEO / AI Search -->
  <div style="background: #f8f9fa; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
    <h2 style="margin: 0 0 12px 0; font-size: 18px;">AI Search (AEO)</h2>
    <p>Queries checked: <strong>${aeo.queriesChecked}</strong> | Citation rate: <strong>${aeo.citationRate.toFixed(1)}%</strong> | New citations: <strong>${aeo.newCitations}</strong></p>
  </div>

  <!-- Token Usage -->
  <div style="background: #f8f9fa; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
    <h2 style="margin: 0 0 12px 0; font-size: 18px;">AI Token Usage</h2>
    <p>Spent this week: <strong>$${tokenUsage.totalSpent.toFixed(2)}</strong> | Budget remaining: <strong>$${tokenUsage.budgetRemaining.toFixed(2)}</strong> | LLM calls: <strong>${tokenUsage.callsMade}</strong></p>
  </div>

  <!-- Behavior Insights -->
  ${
    behaviorInsights.length > 0
      ? `
  <div style="margin-bottom: 20px;">
    <h2 style="font-size: 18px;">Behavior Insights</h2>
    ${behaviorInsights.map((i) => `<p><strong>${i.severity}:</strong> ${i.insight} — <em>${i.recommendation}</em></p>`).join("")}
  </div>
  `
      : ""
  }

  <!-- Footer -->
  <div style="border-top: 1px solid #dee2e6; padding-top: 16px; margin-top: 24px; font-size: 12px; color: #6c757d;">
    <p>Generated by L9 SEO Bot | Autonomous SEO Maintenance Engine</p>
    <p>To approve pending actions, reply to this email with the option letter. To reject, reply "reject [action-id]".</p>
  </div>

</body>
</html>`;
}

// ─── Report Delivery ──────────────────────────────────────────────────────────

export async function generateAndDeliverWeeklyReport(clientId: string): Promise<void> {
  const config = getConfig();
  const data = await collectWeeklyData(clientId);

  if (!data) {
    logger.warn({ clientId }, "No client found for weekly report");
    return;
  }

  const htmlReport = generateHtmlReport(data);

  // Build recipient list
  const toEmail = data.client.ownerEmail;
  const ccEmail = config.OPERATOR_CC_EMAIL;

  if (!toEmail && !ccEmail) {
    logger.warn(
      { clientId, domain: data.client.domain },
      "No recipient configured for weekly report",
    );
    return;
  }

  // Send email
  if (!config.SMTP_PASSWORD) {
    logger.warn("SMTP not configured — weekly report not sent");
    return;
  }

  const transporter = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_PORT === 465,
    auth: {
      user: config.SMTP_USER,
      pass: config.SMTP_PASSWORD,
    },
  });

  const recipients = toEmail || ccEmail!;
  const cc = toEmail && ccEmail ? ccEmail : undefined;

  try {
    await transporter.sendMail({
      from: `"L9 SEO Bot" <${config.OUTREACH_FROM_EMAIL || "bot@l9.dev"}>`,
      to: recipients,
      cc,
      subject: `Weekly SEO Report — ${data.client.domain} (${new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" })})`,
      html: htmlReport,
    });

    logger.info(
      {
        client: data.client.domain,
        // Who, not the address: a log is no place for a customer's e-mail.
        recipient: toEmail ? "client" : "operator",
        copied: cc !== undefined,
        actionsReported: data.actionsExecuted.length,
        pendingApprovals: data.pendingApprovals.length,
      },
      "Weekly report delivered",
    );
  } catch (error: unknown) {
    // Codes only: a mail server's refusal repeats the address it refused.
    const { code, responseCode } = (error ?? {}) as { code?: unknown; responseCode?: unknown };
    logger.error(
      { code, responseCode, client: data.client.domain },
      "Failed to deliver weekly report",
    );
  }
}
