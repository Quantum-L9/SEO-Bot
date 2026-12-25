/* L9_META
 * layer: test
 * role: live_growth_report
 * status: active
 */

/** The report's new sections, and the weekly e-mail, from rows on a real Postgres. */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mail = vi.hoisted(() => ({ reports: [] as Array<{ htmlReport: string }>, modelCalls: 0 }));
vi.mock("axios", () => ({
  default: { post: async () => ({ data: { results: [[3, 90]] } }), isAxiosError: () => false },
}));
vi.mock("../../src/llm/module-calls.js", () => ({
  extractJson: async () => void mail.modelCalls++,
  generateText: async () => void mail.modelCalls++,
}));
vi.mock("../../src/services/notifications.js", () => ({
  getNotificationService: () => ({
    sendAlert: async () => {},
    sendWeeklyReport: async (report: { htmlReport: string }) => void mail.reports.push(report),
  }),
}));

import { closeDb } from "../../src/core/database/index.js";
import { registerSerpHandlers } from "../../src/modules/serp-intelligence/index.js";
import { buildOutcomeReport, previousWeekPeriod } from "../../src/reporting/outcome-report.js";
import { loadOutcomeReportInput } from "../../src/reporting/outcome-report-data.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();
const DAY = 86_400_000;

describe.skipIf(skip)("the growth sections", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;
  let otherId: string;
  const period = previousWeekPeriod(new Date());
  const tables = [
    "intelligence_experiments",
    "action_log",
    "link_prospects",
    "page_engagement",
    "job_executions",
  ];

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `report-${Date.now()}`);
    otherId = await seedClient(ctx.db, `report-other-${Date.now()}`);
    await ctx.db.execute(sql`UPDATE clients SET posthog_project_id = '7'`);
    const day = new Date(period.from.getTime() + DAY).toISOString().slice(0, 10);
    const within = new Date(period.from.getTime() + 2 * DAY);
    for (const [id, times] of [
      [clientId, 1],
      [otherId, 9],
    ] as const) {
      const landings = JSON.stringify([
        { channel: "Organic Search", device: "Mobile", sessions: 20 * times, acted: 2 },
      ]);
      const coverage = JSON.stringify({
        kind: "engagement_coverage",
        measuredOn: day,
        readAt: day,
        pages: 1,
        truncated: false,
      });
      await ctx.db.execute(sql`
        INSERT INTO page_engagement (client_id, page_path, period, measured_on, total_pageviews, sessions, cta_clicks, landings)
        VALUES (${id}::uuid, '/roofing', ${day}, ${day}::date, ${40 * times}, 30, 5, ${landings}::jsonb)
      `);
      await ctx.db.execute(sql`
        INSERT INTO job_executions (job_name, client_id, status, started_at, metadata)
        VALUES ('behavior:pull-engagement:coverage', ${id}::uuid, 'completed', now(), ${coverage}::jsonb)
      `);
      await ctx.db.execute(sql`
        INSERT INTO link_prospects (client_id, target_url, referring_domain, tactic, status, link_state,
          link_evidence, link_first_seen, link_last_seen, link_checked_at)
        VALUES (${id}::uuid, 'https://good.example/x', 'good.example', 'resource_page', 'outreach_queued', 'live',
          '{"rel":["ugc"]}'::jsonb, ${within}, ${within}, ${within})
      `);
      await ctx.db.execute(sql`
        INSERT INTO action_log (client_id, module, action, description, rationale, triggered_by, risk_level, reversible, status, metadata, approved_by, approved_at)
        SELECT ${id}::uuid, 'serp-intelligence', 'meta_title_update', 'd', 'r', 't', 'low', true, status, '{"proposalOnly":true}'::jsonb, 'op', now()
        FROM unnest(ARRAY['pending_approval','approved']) AS status
      `);
      await ctx.db.execute(sql`
        INSERT INTO intelligence_experiments (client_id, hypothesis, target_metric, entity_type, entity_id,
          baseline_start, baseline_end, measurement_start, measurement_end, status, result)
        SELECT ${id}::uuid, 'h', 'page_search_ctr', 'page', '/roofing', ${within}, ${within}, ${within}, ${within}, status, result::jsonb
        FROM (VALUES ('measured', '{"verdict":"improved","learnings":"CONFIRMED: h","comparison":{"sampleCountBaseline":12,"sampleCountMeasured":27}}'),
                     ('inconclusive', '{"withdrawn":true}'), ('measuring', '{}')) AS e(status, result)
      `);
    }
    await ctx.db.execute(sql`
      INSERT INTO job_executions (job_name, client_id, status, started_at, error)
      VALUES ('serp:pull-search-console', ${clientId}::uuid, 'failed', now(), 'Search Console refused: HTTP 403')
    `);
    await ctx.db.execute(sql`
      UPDATE clients SET config = '{"discoverability":{"capabilities":{"search_performance":true}}}'::jsonb WHERE id = ${clientId}::uuid
    `);
  });
  afterAll(async () => {
    for (const table of tables) await ctx.db.execute(sql`DELETE FROM ${sql.identifier(table)}`);
    await dropClient(ctx.db, clientId);
    await dropClient(ctx.db, otherId);
    await ctx.pool.end();
    await closeDb();
  });

  it("report one client's week, with its verdict and its failed pull", async () => {
    const input = await loadOutcomeReportInput(clientId, period);
    if (!input) throw new Error("no input");
    const report = buildOutcomeReport(input);
    expect(report.engagement.data).toMatchObject({ daysRead: 1, days: 7, pageviews: 40 });
    expect(report.links.data).toMatchObject({
      live: 1,
      newInPeriod: 1,
      examples: [expect.objectContaining({ site: "good.example", rel: ["ugc"] })],
    });
    expect(report.changes.data).toMatchObject({
      waitingForApproval: 1,
      waitingForRelease: 1,
      measuring: 1,
      verdicts: [expect.objectContaining({ verdict: "improved", samples: [12, 27] })],
    });
    expect(report.searchConsole.note).toContain("HTTP 403");
  });

  it("make the weekly e-mail, without a model", async () => {
    const handlers = new Map<string, (job: unknown) => Promise<void>>();
    registerSerpHandlers({
      registerHandler: (name: string, handler: (job: unknown) => Promise<void>) =>
        handlers.set(name, handler),
    } as never);
    await handlers.get("reports:weekly-summary")?.({ data: { clientId, clientDomain: "x" } });
    expect(mail.modelCalls).toBe(0);
    expect(mail.reports).toHaveLength(1);
    expect(mail.reports[0].htmlReport).toContain("Form attempts: 3");
    expect(mail.reports[0].htmlReport).toContain("CONFIRMED: h");
  });
});
