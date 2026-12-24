/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * Vitals readings in a real Postgres: what migration 0011 made of the rows that
 * were there, and that the page-experience view and the LCP regression query
 * compare like with like.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { lcpRegressionExtractor } from "../../src/intelligence/signal-extractor.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();
const PAGE = "https://live.example/roofing";

describe.skipIf(skip)("stored vitals readings", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;

  const rows = async (query: ReturnType<typeof sql>) =>
    ((await ctx.db.execute(query)) as unknown as { rows: Record<string, unknown>[] }).rows;
  const seed = (row: {
    source: string;
    lcp: number | null;
    days: number;
    scope?: string | null;
    device?: string;
    status?: string;
    url?: string;
  }) =>
    ctx.db.execute(sql`
      INSERT INTO web_vitals (client_id, url, source, scope, device, status, lcp, measured_at)
      VALUES (${clientId}::uuid, ${row.url ?? PAGE}, ${row.source},
              ${row.scope === undefined ? "page" : row.scope}, ${row.device ?? "mobile"},
              ${row.status ?? "measured"}, ${row.lcp}, now() - ${row.days} * interval '1 day')
    `);

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `live-wv-${Date.now()}`);
    await ctx.db.execute(sql`
      INSERT INTO page_engagement (client_id, page_path, period, exit_rate, total_pageviews)
      VALUES (${clientId}::uuid, '/roofing', 'weekly', 0.8, 500), (${clientId}::uuid, '/', 'weekly', 0.8, 900)
    `);
  });
  beforeEach(() => ctx.db.execute(sql`DELETE FROM web_vitals WHERE client_id = ${clientId}::uuid`));
  afterAll(async () => {
    await ctx.db.execute(sql`DELETE FROM web_vitals WHERE client_id = ${clientId}::uuid`);
    await ctx.db.execute(sql`DELETE FROM page_engagement WHERE client_id = ${clientId}::uuid`);
    await dropClient(ctx.db, clientId);
    await ctx.pool.end();
  });

  const risks = () =>
    rows(sql`
      SELECT page_path, source, lcp, risk_level FROM reporting.page_experience_risks
      WHERE client_id = ${clientId}::uuid ORDER BY page_path
    `);
  const regressions = () => rows(lcpRegressionExtractor.query(clientId));

  it("shows visitors' reading of a page over a newer lab run", async () => {
    await seed({ source: "rum", lcp: 5200, days: 2 });
    await seed({ source: "psi", lcp: 1400, days: 0 });
    expect(await risks()).toEqual([
      { page_path: "/roofing", source: "rum", lcp: 5200, risk_level: "critical" },
    ]);
  });

  it("never files the whole site's reading, a failure or an old average under a page", async () => {
    await seed({
      source: "crux",
      scope: "origin",
      lcp: 9000,
      days: 0,
      url: "https://live.example",
    });
    await seed({ source: "rum", scope: null, lcp: 9000, days: 0 });
    await seed({ source: "psi", status: "failed", lcp: null, days: 0 });
    expect(await risks()).toEqual([]);
  });

  it("finds a regression of a page against itself in the same source and device", async () => {
    for (const days of [5, 6, 7]) await seed({ source: "psi", lcp: 2000, days });
    await seed({ source: "psi", lcp: 4000, days: 0 });
    expect(await regressions()).toEqual([
      expect.objectContaining({ page_path: "/roofing", source: "psi", current_lcp: 4000 }),
    ]);
  });

  it("finds none between sources, devices, or a page and the site", async () => {
    for (const days of [5, 6, 7]) await seed({ source: "psi", lcp: 2000, days });
    await seed({ source: "rum", lcp: 4000, days: 0 });
    await seed({ source: "psi", lcp: 4000, days: 0, device: "desktop" });
    await seed({ source: "psi", lcp: 4000, days: 0, scope: "origin" });
    expect(await regressions()).toEqual([]);
  });

  it("accepts an insert from code that does not know the new columns", async () => {
    await ctx.db.execute(
      sql`INSERT INTO web_vitals (client_id, url, source, lcp) VALUES (${clientId}::uuid, ${PAGE}, 'psi', 1000)`,
    );
    expect(
      await rows(sql`SELECT status, scope FROM web_vitals WHERE client_id = ${clientId}::uuid`),
    ).toEqual([{ status: "measured", scope: null }]);
  });
});
