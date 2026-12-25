/* L9_META
 * layer: test
 * role: live_growth_signals
 * status: active
 */

/**
 * The growth findings and their verdicts on a real Postgres (ADR-0028). Which property,
 * whose host, how many days and which control are decided in SQL, so only a database
 * shows them. All rows are fixtures.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeDb } from "../../src/core/database/index.js";
import { landingWithoutActionExtractor } from "../../src/intelligence/behavior-signal.js";
import type { GrowthTargetMetric } from "../../src/intelligence/growth-comparison.js";
import {
  measureDueExperiments,
  openExperiment,
} from "../../src/intelligence/outcome-attributor.js";
import {
  searchClickDeclineExtractor,
  searchCtrGapExtractor,
  searchNearPageOneExtractor,
} from "../../src/intelligence/search-signal.js";
import { extractSignals } from "../../src/intelligence/signal-extractor.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();
const DAY = 86_400_000;
const PROPERTY = "sc-domain:growth.example";
const dayAt = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
/** The newest finalized day: Google is about three days behind. */
const LAG = 3;

type PageDay = [url: string, clicks: number, impressions: number, position: number];

describe.skipIf(skip)("growth findings from stored days", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;
  let otherId: string;

  const store = async (
    ago: number,
    pages: PageDay[],
    options: { id?: string; property?: string } = {},
  ) => {
    const { id = clientId, property = PROPERTY } = options;
    const rows: [string, string, number, number, number][] = [
      ["total", "", pages.reduce((n, p) => n + p[1], 0), pages.reduce((n, p) => n + p[2], 0), 5],
      ...pages.map((p): [string, string, number, number, number] => ["page", ...p]),
    ];
    const values = rows.map(
      ([
        dimension,
        key,
        clicks,
        impressions,
        position,
      ]) => sql`(${id}::uuid, ${property}, ${dayAt(ago)}::date,
        ${dimension}, ${key}, md5(${key}), ${clicks}, ${impressions}, 0, ${position}, now())`,
    );
    await ctx.db.execute(sql`
      INSERT INTO search_console_daily (client_id, property, date, dimension, key, key_hash,
        clicks, impressions, ctr, position, fetched_at)
      VALUES ${sql.join(values, sql`, `)}
    `);
  };
  const days = (from: number, count: number) => Array.from({ length: count }, (_, n) => from + n);
  const url = (path: string, host = "growth.example") => `https://${host}${path}`;
  const PEERS: PageDay[] = [
    [url("/p1"), 10, 100, 3],
    [url("/p2"), 10, 100, 3],
    [url("/p3"), 10, 100, 3],
  ];
  const find = async (extractor: Parameters<typeof extractSignals>[1][number]) => {
    const { signals, failures } = await extractSignals(clientId, [extractor]);
    expect(failures).toEqual([]);
    return signals;
  };

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `growth-${Date.now()}`);
    otherId = await seedClient(ctx.db, `growth-other-${Date.now()}`);
    // Stored as an operator may have typed it.
    await ctx.db.execute(
      sql`UPDATE clients SET domain = 'https://WWW.Growth.example/' WHERE id = ${clientId}::uuid`,
    );
  });
  const clean = async () => {
    for (const table of ["intelligence_experiments", "search_console_daily", "page_engagement"])
      await ctx.db.execute(
        sql`DELETE FROM ${sql.identifier(table)} WHERE client_id IN (${clientId}::uuid, ${otherId}::uuid)`,
      );
  };
  beforeEach(clean);
  afterAll(async () => {
    await clean();
    await dropClient(ctx.db, clientId);
    await dropClient(ctx.db, otherId);
    await ctx.pool.end();
    await closeDb();
  });

  it("finds the page clicked less than its peers, adding its spellings up", async () => {
    for (const ago of days(LAG, 28))
      await store(ago, [
        ...PEERS,
        [url("/quiet/"), 1, 60, 3],
        [url("/quiet?utm=x", "www.growth.example"), 0, 40, 3],
      ]);
    const [signal, ...rest] = await find(searchCtrGapExtractor);
    expect(rest).toEqual([]);
    expect(signal).toMatchObject({
      entityId: "/quiet",
      evidence: {
        clicks: 28,
        impressions: 2800,
        peer_click_rate: 0.1,
        peer_pages: 3,
        window_end: dayAt(LAG),
        window_start: dayAt(LAG + 27),
      },
    });
  });

  it("leaves out the home page, another host of the property and another client", async () => {
    for (const ago of days(LAG, 28)) {
      await store(ago, [
        ...PEERS,
        [url("/"), 0, 100, 3],
        [url("/quiet", "blog.growth.example"), 0, 100, 3],
      ]);
      await store(ago, [[url("/quiet"), 0, 9000, 3]], { id: otherId });
    }
    expect(await find(searchCtrGapExtractor)).toEqual([]);
  });

  it("does not count one site's clicks twice after it changed property", async () => {
    for (const ago of days(LAG, 28)) {
      await store(ago, [[url("/near"), 1, 40, 12]]);
      // The old property, whose newest day is older.
      if (ago > LAG)
        await store(ago, [[url("/near"), 1, 40, 12]], { property: "https://growth.example/" });
    }
    const [signal] = await find(searchNearPageOneExtractor);
    expect(signal.evidence).toMatchObject({ impressions: 1120, clicks: 28 });
  });

  it("says nothing when the days are too few or too old", async () => {
    for (const ago of days(LAG, 14)) await store(ago, [[url("/near"), 1, 400, 12]]);
    expect(await find(searchNearPageOneExtractor)).toEqual([]);
    await clean();
    for (const ago of days(30, 28)) await store(ago, [[url("/near"), 1, 400, 12]]);
    expect(await find(searchNearPageOneExtractor)).toEqual([]);
  });

  it("finds a page that lost its clicks alone, and only with every day of both windows", async () => {
    const history = async (missing?: number, rest = 20) => {
      await clean();
      for (const ago of days(LAG, 56)) {
        if (ago === missing) continue;
        const recent = ago < LAG + 28;
        await store(ago, [
          [url("/fell"), recent ? 1 : 10, 100, 4],
          [url("/other"), recent ? rest : 20, 200, 4],
        ]);
      }
      return find(searchClickDeclineExtractor);
    };
    expect(await history()).toEqual([
      expect.objectContaining({
        entityId: "/fell",
        evidence: expect.objectContaining({
          clicks: 28,
          previous_clicks: 280,
          rest_of_site_change: 0,
        }),
      }),
    ]);
    expect(await history(LAG + 40)).toEqual([]);
    // The whole site fell: not this page's doing.
    expect(await history(undefined, 2)).toEqual([]);
  });

  it("finds a landing page whose visitors from Google do nothing", async () => {
    const land = (page: string, ago: number, segments: object[]) =>
      ctx.db.execute(sql`
        INSERT INTO page_engagement (client_id, page_path, period, measured_on, landings)
        VALUES (${clientId}::uuid, ${page}, ${dayAt(ago)}, ${dayAt(ago)}::date, ${JSON.stringify(segments)}::jsonb)
      `);
    const organic = (sessions: number, acted: number, device = "Mobile") => ({
      channel: "Organic Search",
      device,
      sessions,
      acted,
    });
    for (const ago of days(1, 10)) {
      await land("/quiet", ago, [
        organic(20, 0),
        organic(10, 0, "Desktop"),
        { channel: "Paid Search", device: "Mobile", sessions: 50, acted: 40 },
      ]);
      await land("/good", ago, [organic(20, 3)]);
    }
    const [signal, ...rest] = await find(landingWithoutActionExtractor);
    expect(rest).toEqual([]);
    expect(signal).toMatchObject({
      entityId: "/quiet",
      evidence: {
        sessions: 300,
        acted: 0,
        peer_action_rate: 0.15,
        by_device: [
          { device: "Mobile", sessions: 200, acted: 0 },
          { device: "Desktop", sessions: 100, acted: 0 },
        ],
      },
    });
  });

  describe("a verdict", () => {
    const released = new Date(Date.now() - 40 * DAY);
    const open = (targetMetric: GrowthTargetMetric) =>
      openExperiment({
        clientId,
        decisionId: null,
        actionOutcomeId: null,
        hypothesis: "h",
        targetMetric,
        entityType: "page",
        entityId: "/a",
        executedAt: released,
        releaseContractId: "r",
        baselineDays: 14,
        measurementDays: 28,
      });
    /** `page` per day before and after the release, beside a steady rest of the site. */
    const history = async (before: PageDay, after: PageDay, rest: [number, number] = [50, 50]) => {
      for (const ago of days(LAG, 60)) {
        const past = ago > 40;
        await store(ago, [past ? before : after, [url("/rest"), rest[past ? 0 : 1], 500, 5]]);
      }
    };
    const judge = async () => (await measureDueExperiments())[0];

    it("credits a higher click rate at the same position", async () => {
      await open("page_search_ctr");
      await history([url("/a"), 2, 200, 4], [url("/a"), 10, 200, 4.2]);
      expect(await judge()).toMatchObject({ verdict: "improved" });
    });

    it("gives none when the page was also shown higher", async () => {
      await open("page_search_ctr");
      await history([url("/a"), 2, 200, 9], [url("/a"), 10, 200, 3]);
      const { verdict, learnings } = await judge();
      expect(verdict).toBe("inconclusive");
      expect(learnings).toContain("average position moved from 9.0 to 3.0");
    });

    it("gives none when the whole site gained the same", async () => {
      await open("page_search_clicks");
      await history([url("/a"), 5, 200, 4], [url("/a"), 10, 200, 4], [50, 100]);
      const { verdict, learnings } = await judge();
      expect(verdict).toBe("inconclusive");
      expect(learnings).toContain("the rest of the site moved the same way");
    });

    it("gives none for a difference that chance would make", async () => {
      await open("page_search_clicks");
      await history([url("/a"), 5, 200, 4], [url("/a"), 4, 200, 4]);
      const { verdict, learnings } = await judge();
      expect(verdict).toBe("inconclusive");
      expect(learnings).toContain("within what chance alone would give");
    });

    it("credits clicks the rest of the site did not gain, a day without the page as 0", async () => {
      await open("page_search_clicks");
      await history([url("/a"), 5, 200, 4], [url("/a"), 12, 200, 4]);
      const { verdict, comparison } = await judge();
      expect(verdict).toBe("improved");
      expect(comparison).toMatchObject({ baseline: 5, measured: 12 });
    });

    it("waits for Google's last days instead of reading them as a fall", async () => {
      await openExperiment({
        clientId,
        decisionId: null,
        actionOutcomeId: null,
        hypothesis: "h",
        targetMetric: "page_search_clicks",
        entityType: "page",
        entityId: "/a",
        executedAt: new Date(Date.now() - 29 * DAY),
        releaseContractId: "r",
        baselineDays: 14,
        measurementDays: 28,
      });
      await history([url("/a"), 5, 200, 4], [url("/a"), 5, 200, 4]);
      expect(await measureDueExperiments()).toEqual([]);
      const { rows } = (await ctx.db.execute(sql`
        SELECT status FROM intelligence_experiments WHERE client_id = ${clientId}::uuid
      `)) as unknown as { rows: { status: string }[] };
      expect(rows).toEqual([{ status: "measuring" }]);
      // Days later they still are not in: judged on what there is.
      expect(await measureDueExperiments(new Date(Date.now() + 12 * DAY))).toHaveLength(1);
    });
  });
});
