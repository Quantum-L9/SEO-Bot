/* L9_META
 * layer: test
 * role: live_geographic_signals
 * status: active
 */

/**
 * Findings about places, from stored rows to a scored opportunity on real
 * Postgres (ADR-0025). The windows, the market partition and the "never observed"
 * rule are SQL, so only the database can show them.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb } from "../../src/core/database/index.js";
import { buildOpportunities } from "../../src/intelligence/opportunity-scorer.js";
import {
  measureDueExperiments,
  openExperiment,
} from "../../src/intelligence/outcome-attributor.js";
import {
  extractSignals,
  localCompetitorExtractor,
  marketVisibilityExtractor,
  rankingPageExtractor,
  undeclaredPlaceExtractor,
} from "../../src/intelligence/signal-extractor.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();

const key = (state: string) => `${state.toLowerCase()},united states|english|desktop`;
const config = {
  targetKeywords: [
    { keyword: "cancer insurance", targetPage: "/cancer-insurance" },
    { keyword: "accident insurance", targetPage: "/accident" },
    { keyword: "life insurance florida", targetPage: "/life" },
  ],
  geography: {
    schema: "l9.client-geography/v1",
    service_area_model: "state_based",
    countries: ["US"],
    primary_state: "TN",
    states_served: ["TN", "KY", "GA"],
    service_areas: [],
    physical_locations: [],
    source_refs: [],
  },
};

describe.skipIf(skip)("geographic signals from stored observations", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;

  const rank = (
    keyword: string,
    state: string,
    daysAgo: number,
    position: number | null,
    url: string | null = null,
  ) =>
    ctx.db.execute(sql`
      INSERT INTO serp_rankings (client_id, keyword, position, url, checked_at, market_key,
        location_name, primary_market)
      VALUES (${clientId}::uuid, ${keyword}, ${position}, ${url},
        now() - make_interval(days => ${daysAgo}), ${key(state)}, ${`${state},United States`},
        ${state === "Tennessee"})
    `);
  const pack = (state: string, daysAgo: number, outcome: string) =>
    ctx.db.execute(sql`
      INSERT INTO local_visibility (client_id, keyword, surface, market_key, location_name,
        language_name, device, primary_market, outcome, listings, checked_at)
      VALUES (${clientId}::uuid, 'accident insurance', 'local_pack', ${key(state)},
        ${`${state},United States`}, 'English', 'desktop', ${state === "Tennessee"}, ${outcome},
        '[{"position":1,"title":"R","domain":"rival.example"}]'::jsonb,
        now() - make_interval(days => ${daysAgo}))
    `);
  /** An actioned opportunity about keyword "k" in one place, its action and its decision. */
  const finding = async (state: string, primary: boolean, experimentId?: string) => {
    const evidence = {
      signals: [{ evidence: { keyword: "k", market_key: key(state), primary_market: primary } }],
    };
    const rows = await ctx.db.execute(sql`
      WITH o AS (
        INSERT INTO intelligence_opportunities (client_id, opportunity_type, title, description,
          target_keyword, score, status, fingerprint, evidence)
        VALUES (${clientId}::uuid, 'service_area_visibility', 't', 'd', 'k', 30, 'actioned',
          ${state}, ${JSON.stringify(evidence)}::jsonb)
        RETURNING id
      ), a AS (
        INSERT INTO action_log (client_id, module, action, description, rationale, risk_level,
          reversible, status, triggered_by, created_at, executed_at, metadata)
        VALUES (${clientId}::uuid, 'intelligence', 'content_rewrite', 'd', 'r', 'medium',
          true, 'approved', 'test', now() - interval '10 days', now(),
          jsonb_build_object('proposalOnly', true, 'experiment_id', ${experimentId ?? null}::text,
            'release', jsonb_build_object('contractId', 'live-geo', 'releasedAt',
              to_char(now() AT TIME ZONE 'UTC' - interval '5 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))))
        RETURNING id
      ), d AS (
        INSERT INTO intelligence_decisions (client_id, opportunity_id, decision_type, decision,
          rationale, action_log_id)
        SELECT ${clientId}::uuid, o.id, 'x', 'propose_action', 'r', a.id FROM o, a
        RETURNING id, opportunity_id
      )
      SELECT id AS "decisionId", opportunity_id AS "opportunityId" FROM d
    `);
    return (rows as unknown as { rows: { decisionId: string; opportunityId: string }[] }).rows[0];
  };
  const signals = async () => {
    const result = await extractSignals(clientId, [
      marketVisibilityExtractor,
      localCompetitorExtractor,
      rankingPageExtractor,
      undeclaredPlaceExtractor,
    ]);
    expect(result.failures).toEqual([]);
    return result.signals;
  };

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `live-geo-${Date.now()}`);
    await ctx.db.execute(
      sql`UPDATE clients SET config = ${JSON.stringify(config)}::jsonb WHERE id = ${clientId}::uuid`,
    );
    for (const days of [35, 20, 5]) {
      // Strong at home, invisible next door. Georgia was never checked.
      await rank("cancer insurance", "Tennessee", days, 4, "https://c.example/cancer-insurance");
      await rank("cancer insurance", "Kentucky", days, null);
      // A page of its own is declared, and the blog ranks.
      await rank("accident insurance", "Tennessee", days, 6, "https://c.example/blog");
      // Doubt is not absence.
      await pack("Tennessee", days, "absent");
      await pack("Kentucky", days, days === 5 ? "unconfirmed" : "absent");
    }
    // Checked twice, but for less than four weeks.
    await rank("life insurance florida", "Tennessee", 6, null);
    await rank("life insurance florida", "Tennessee", 3, null);
    await ctx.db.execute(sql`
      INSERT INTO competitor_snapshots (client_id, competitor_domain, keyword, position, market_key, checked_at)
      SELECT ${clientId}::uuid, 'ky-rival.example', 'cancer insurance', 1, ${key("Kentucky")},
             max(checked_at) FROM serp_rankings
      WHERE client_id = ${clientId}::uuid AND market_key = ${key("Kentucky")}
    `);
  });

  afterAll(async () => {
    await ctx.db.execute(
      sql`DELETE FROM intelligence_experiments WHERE client_id = ${clientId}::uuid`,
    );
    await ctx.db.execute(
      sql`DELETE FROM intelligence_decisions WHERE client_id = ${clientId}::uuid`,
    );
    await ctx.db.execute(
      sql`DELETE FROM intelligence_opportunities WHERE client_id = ${clientId}::uuid`,
    );
    await ctx.db.execute(sql`DELETE FROM action_log WHERE client_id = ${clientId}::uuid`);
    await ctx.db.execute(sql`DELETE FROM competitor_snapshots WHERE client_id = ${clientId}::uuid`);
    await dropClient(ctx.db, clientId);
    await ctx.pool.end();
    await closeDb();
  });

  it("finds each problem in its own place, and nothing where nobody looked", async () => {
    const found = (await signals()).map((s) => [s.signalType, s.entityId]).sort();
    expect(found).toEqual([
      ["local_competitor_advantage", "accident insurance in Tennessee (local pack)"],
      ["market_visibility_gap", "cancer insurance in Kentucky"],
      ["ranking_page_mismatch", "accident insurance in Tennessee"],
      ["undeclared_place_keyword", "life insurance florida"],
    ]);
  });

  it("turns them into one piece of work per page, above the default threshold", async () => {
    const { opportunities, ungrouped } = buildOpportunities(await signals());
    expect(ungrouped).toEqual([]);
    const byPage = Object.fromEntries(opportunities.map((o) => [o.targetUrl, o]));
    expect(byPage["/cancer-insurance"]).toMatchObject({
      opportunityType: "service_area_visibility",
      targetKeyword: "cancer insurance",
    });
    expect(byPage["/cancer-insurance"]?.description).toContain("ky-rival.example");
    expect(byPage["/accident"]?.opportunityType).toBe("keyword_page_mismatch");
    for (const page of ["/cancer-insurance", "/accident"])
      expect(byPage[page]?.score).toBeGreaterThanOrEqual(20);
  });

  it("judges a change for Kentucky by Kentucky, not by the primary market", async () => {
    const HOUR = 3_600_000;
    const released = Date.now() - 120 * HOUR;
    const check = (state: string, position: number, hours: number) =>
      ctx.db.execute(sql`
        INSERT INTO serp_rankings (client_id, keyword, position, checked_at, market_key, primary_market)
        VALUES (${clientId}::uuid, 'k', ${position},
          ${new Date(released + hours * HOUR).toISOString()}::timestamp, ${key(state)},
          ${state === "Tennessee"})
      `);
    for (const hours of [6, 12, 18]) {
      await check("Kentucky", 18, -hours);
      await check("Kentucky", 7, hours);
      await check("Tennessee", 3, -hours);
      await check("Tennessee", 30, hours);
    }
    // Two findings about one keyword, shipped by one release: one experiment.
    const kentucky = await finding("Kentucky", false);
    const experimentId = await openExperiment({
      clientId,
      decisionId: kentucky.decisionId,
      actionOutcomeId: null,
      hypothesis: "h",
      targetMetric: "serp_position",
      entityType: "keyword",
      entityId: "k",
      executedAt: new Date(released),
      releaseContractId: "live-geo",
      baselineDays: 2,
      measurementDays: 2,
    });
    const tennessee = await finding("Tennessee", true, experimentId);
    const measured = (await measureDueExperiments()).find((m) => m.experimentId === experimentId);
    expect(measured).toMatchObject({
      verdict: "improved",
      comparison: { baseline: 18, measured: 7 },
      opportunityStatus: "resolved",
    });
    const rows = await ctx.db.execute(sql`
      SELECT id, status FROM intelligence_opportunities WHERE client_id = ${clientId}::uuid
    `);
    const status = new Map(
      (rows as unknown as { rows: { id: string; status: string }[] }).rows.map((r) => [
        r.id,
        r.status,
      ]),
    );
    expect(status.get(kentucky.opportunityId)).toBe("resolved");
    // Tennessee fell from 3 to 30. Kentucky's rise must not close it.
    expect(status.get(tennessee.opportunityId)).toBe("actioned");
  });
});
