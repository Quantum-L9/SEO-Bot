/* L9_META
 * layer: test
 * role: live_ranking_markets
 * status: active
 */

/**
 * Two search markets of one keyword, on the migrated schema (ADR-0023). The views,
 * the materialized view and the benchmark are SQL, so only Postgres can show that
 * they keep the markets apart and that a refresh survives a second one.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb } from "../../src/core/database/index.js";
import {
  measureDueExperiments,
  openExperiment,
} from "../../src/intelligence/outcome-attributor.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();

const KEYWORD = "life insurance agent";
const TN = "tennessee,united states|english|desktop";
const KY = "kentucky,united states|english|desktop";
const NATIONAL = "united states|english|desktop";

describe.skipIf(skip)("rankings of two search markets", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;

  async function rows(query: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> {
    return ((await ctx.db.execute(query)) as unknown as { rows: Record<string, unknown>[] }).rows;
  }
  const insert = (
    position: number,
    previous: number | null,
    hoursAgo: number,
    market: { key: string; location: string; primary: boolean } | null,
  ) =>
    ctx.db.execute(sql`
      INSERT INTO serp_rankings
        (client_id, keyword, position, previous_position, device, checked_at,
         market_key, location_name, primary_market)
      VALUES (${clientId}::uuid, ${KEYWORD}, ${position}, ${previous}, 'desktop',
              now() - make_interval(hours => ${hoursAgo}),
              ${market?.key ?? null}, ${market?.location ?? null}, ${market?.primary ?? null})
    `);

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `live-markets-${Date.now()}`);
    // A row stored before migration 0009, then the client's real markets.
    await insert(2, null, 4, null);
    await insert(9, 3, 3, { key: TN, location: "Tennessee,United States", primary: true });
    await insert(60, 20, 1, { key: KY, location: "Kentucky,United States", primary: false });
  });

  afterAll(async () => {
    await dropClient(ctx.db, clientId);
    await ctx.pool.end();
    await closeDb();
  });

  it("keeps one latest position per market, and marks the primary one", async () => {
    const latest = await rows(sql`
      SELECT market_key, position, primary_market FROM reporting.latest_serp_rankings
      WHERE client_id = ${clientId}::uuid ORDER BY market_key
    `);
    expect(latest).toEqual([
      { market_key: KY, position: 60, primary_market: false },
      { market_key: TN, position: 9, primary_market: true },
      // The row without a market is the national series it was measured in.
      { market_key: NATIONAL, position: 2, primary_market: false },
    ]);
  });

  it("reports the drop of each market with its own place", async () => {
    const drops = await rows(sql`
      SELECT location_name, position_delta, primary_market FROM reporting.keyword_drops_7d
      WHERE client_id = ${clientId}::uuid ORDER BY position_delta
    `);
    expect(drops).toEqual([
      { location_name: "Tennessee,United States", position_delta: 6, primary_market: true },
      { location_name: "Kentucky,United States", position_delta: 40, primary_market: false },
    ]);
  });

  it("refreshes the materialized view twice with several markets, one row for each", async () => {
    for (let pass = 0; pass < 2; pass++)
      await ctx.db.execute(
        sql`REFRESH MATERIALIZED VIEW CONCURRENTLY reporting.mv_weekly_keyword_movements`,
      );
    const weekly = await rows(sql`
      SELECT market_key, sum(samples)::int AS samples FROM reporting.mv_weekly_keyword_movements
      WHERE client_id = ${clientId}::uuid GROUP BY 1 ORDER BY 1
    `);
    expect(weekly).toEqual([KY, TN, NATIONAL].map((market_key) => ({ market_key, samples: 1 })));
  });

  it("benchmarks the primary market, not the average of three places", async () => {
    const [current] = await rows(sql`
      SELECT avg_position::float AS avg_position FROM reporting.client_period_metrics
      WHERE client_id = ${clientId}::uuid ORDER BY period DESC LIMIT 1
    `);
    expect(current).toEqual({ avg_position: 9 });
  });

  it("judges an experiment in the primary market, whatever happened in another", async () => {
    const keyword = "medicare help";
    const HOUR = 3_600_000;
    const released = Date.now() - 120 * HOUR;
    const check = (market: string, primary: boolean, position: number, hours: number) =>
      ctx.db.execute(sql`
        INSERT INTO serp_rankings (client_id, keyword, position, checked_at, market_key, primary_market)
        VALUES (${clientId}::uuid, ${keyword}, ${position},
                ${new Date(released + hours * HOUR).toISOString()}::timestamp, ${market}, ${primary})
      `);
    for (const hours of [6, 12, 18]) {
      await check(TN, true, 12, -hours);
      await check(TN, true, 6, hours);
      // The other market moves the other way, and further.
      await check(KY, false, 5, -hours);
      await check(KY, false, 90, hours);
    }
    const experimentId = await openExperiment({
      clientId,
      decisionId: null,
      actionOutcomeId: null,
      hypothesis: "h",
      targetMetric: "serp_position",
      entityType: "keyword",
      entityId: keyword,
      executedAt: new Date(released),
      releaseContractId: "live",
      baselineDays: 2,
      measurementDays: 2,
    });
    const measured = (await measureDueExperiments()).find((m) => m.experimentId === experimentId);
    await ctx.db.execute(
      sql`DELETE FROM intelligence_experiments WHERE client_id = ${clientId}::uuid`,
    );
    expect(measured).toMatchObject({
      verdict: "improved",
      comparison: { baseline: 12, measured: 6, sampleCountBaseline: 3, sampleCountMeasured: 3 },
    });
  });
});
