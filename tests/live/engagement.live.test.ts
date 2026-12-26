/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * Engagement days on a real Postgres: a day read again corrects its rows, a database
 * that already holds duplicate rows can be migrated, an experiment counts days and not
 * runs, and an old bad day stops raising a finding.
 *
 * PostHog is answered from fixtures. Nothing here leaves the machine.
 */

import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ answers: [] as unknown[] }));
vi.mock("axios", () => ({
  default: {
    post: vi.fn(async () => {
      const answer = state.answers.shift();
      if (answer instanceof Error) throw answer;
      return { data: { results: answer ?? [] } };
    }),
    isAxiosError: () => false,
  },
}));

import { closeDb } from "../../src/core/database/index.js";
import {
  buildWindows,
  measureDueExperiments,
  openExperiment,
} from "../../src/intelligence/outcome-attributor.js";
import { pageExperienceExtractor } from "../../src/intelligence/signal-extractor.js";
import { registerBehaviorHandlers } from "../../src/modules/behavior-intelligence/index.js";
import {
  connect,
  DATABASE_URL,
  dropClient,
  liveServicesUnavailable,
  seedClient,
} from "./services.js";

const skip = await liveServicesUnavailable();
const DAY = 86_400_000;
const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);

const handlers = new Map<string, (job: unknown) => Promise<void>>();
registerBehaviorHandlers({
  registerHandler: (name: string, handler: (job: unknown) => Promise<void>) =>
    handlers.set(name, handler),
} as never);

describe.skipIf(skip)("engagement days", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;
  let otherId: string;
  const rows = async (query: ReturnType<typeof sql>) =>
    ((await ctx.db.execute(query)) as unknown as { rows: Record<string, unknown>[] }).rows;
  const pull = (id = clientId) =>
    handlers.get("behavior:pull-engagement")?.({ data: { clientId: id, clientDomain: "x" } });
  const stored = () =>
    rows(sql`
      SELECT page_path, measured_on::text AS day, total_pageviews AS views, sessions, landings
      FROM page_engagement WHERE client_id = ${clientId}::uuid ORDER BY measured_on NULLS FIRST, page_path
    `);
  /** Marks the six days before yesterday as read, so a pull asks for yesterday alone. */
  const cover = async (id: string) => {
    for (let back = 2; back <= 7; back++) {
      const measuredOn = new Date(Date.now() - back * DAY).toISOString().slice(0, 10);
      const metadata = JSON.stringify({
        kind: "engagement_coverage",
        measuredOn,
        readAt: new Date().toISOString(),
        pages: 0,
        truncated: false,
      });
      await ctx.db.execute(sql`
        INSERT INTO job_executions (job_name, client_id, status, started_at, metadata)
        VALUES ('behavior:pull-engagement:coverage', ${id}::uuid, 'completed', now(), ${metadata}::jsonb)
      `);
    }
  };

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `live-eng-${Date.now()}`);
    otherId = await seedClient(ctx.db, `live-eng-other-${Date.now()}`);
    await ctx.db.execute(sql`UPDATE clients SET posthog_project_id = '7'`);
  });
  beforeEach(async () => {
    state.answers = [];
    for (const table of [
      "intelligence_experiments",
      "page_engagement",
      "web_vitals",
      "job_executions",
    ])
      await ctx.db.execute(sql`DELETE FROM ${sql.identifier(table)}`);
    await cover(clientId);
    await cover(otherId);
  });
  afterAll(async () => {
    for (const table of [
      "intelligence_experiments",
      "page_engagement",
      "web_vitals",
      "job_executions",
    ])
      await ctx.db.execute(sql`DELETE FROM ${sql.identifier(table)}`);
    await dropClient(ctx.db, clientId);
    await dropClient(ctx.db, otherId);
    await ctx.pool.end();
    await closeDb();
  });

  it("corrects a day it reads again and never adds a second row", async () => {
    const day = (views: number) => [
      [["/roofing", views, 5, 50, 1, 0]],
      [["/roofing", 9, 3, 1 / 3, 60, 1]],
      [],
      [["/roofing", "Organic Search", "Mobile", 6, 1]],
    ];
    state.answers = day(10);
    await pull();
    state.answers = day(12);
    await pull();
    expect(await stored()).toEqual([
      {
        page_path: "/roofing",
        day: yesterday,
        views: 12,
        sessions: 9,
        landings: [{ channel: "Organic Search", device: "Mobile", sessions: 6, acted: 1 }],
      },
    ]);
  });

  it("keeps two clients' readings of the same path apart", async () => {
    state.answers = [[["/", 3, 1, null, 0, 0]], [], [], []];
    await pull();
    state.answers = [[["/", 99, 1, null, 0, 0]], [], [], []];
    await pull(otherId);
    expect((await stored()).map((row) => row.views)).toEqual([3]);
  });

  it("stores nothing of a day it could not read whole, and reads it on the next run", async () => {
    state.answers = [[["/", 3, 1, null, 0, 0]], new Error("down")];
    await expect(pull()).rejects.toThrow(/PostHog engagement query failed/);
    expect(await stored()).toEqual([]);
    const covered = await rows(sql`
      SELECT 1 FROM job_executions WHERE client_id = ${clientId}::uuid AND metadata ->> 'measuredOn' = ${yesterday}
    `);
    expect(covered).toEqual([]);
  });

  it("migrates a database that already holds several rows per page and period", async () => {
    // CREATE DATABASE takes no parameters, so the name is fixed and the statements are constants.
    await ctx.pool.query("DROP DATABASE IF EXISTS engagement_upgrade_test");
    await ctx.pool.query("CREATE DATABASE engagement_upgrade_test");
    const url = new URL(DATABASE_URL);
    url.pathname = "/engagement_upgrade_test";
    const old = new pg.Client({ connectionString: url.toString() });
    await old.connect();
    try {
      const { entries } = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as {
        entries: { tag: string }[];
      };
      const apply = async (tag: string) => {
        for (const part of readFileSync(`drizzle/${tag}.sql`, "utf8").split(
          "--> statement-breakpoint",
        ))
          if (part.trim()) await old.query(part);
      };
      const split = entries.findIndex(({ tag }) => tag.startsWith("0012"));
      for (const { tag } of entries.slice(0, split)) await apply(tag);
      await old.query(
        `INSERT INTO clients (name, domain, industry) VALUES ('a', 'a.example', 'x')`,
      );
      const add = `INSERT INTO page_engagement (client_id, page_path, period, exit_rate)
                   SELECT id, '/x', '2026-12-01', 0.5 FROM clients`;
      for (let run = 0; run < 3; run++) await old.query(add);
      for (const { tag } of entries.slice(split)) await apply(tag);
      const { rows: kept } = await old.query(
        "SELECT count(*)::int AS n, count(measured_on)::int AS dated FROM page_engagement",
      );
      expect(kept).toEqual([{ n: 3, dated: 0 }]);
    } finally {
      await old.end();
      await ctx.pool.query("DROP DATABASE engagement_upgrade_test");
    }
  });

  describe("an exit-rate experiment", () => {
    const released = new Date("2026-11-10T10:00:00.000Z");
    const windows = buildWindows(released, 14, 14);
    const rate = (day: string, exitRate: number, measured = true, at = `${day}T23:00:00Z`) =>
      ctx.db.execute(sql`
        INSERT INTO page_engagement (client_id, page_path, period, exit_rate, measured_on, computed_at)
        VALUES (${clientId}::uuid, '/roofing', ${day}, ${exitRate},
                ${measured ? day : null}::date, ${at}::timestamptz AT TIME ZONE 'UTC')
      `);
    const judge = async () => {
      await openExperiment({
        clientId,
        decisionId: null,
        actionOutcomeId: null,
        hypothesis: "h",
        targetMetric: "page_exit_rate",
        entityType: "page",
        entityId: "/roofing",
        executedAt: released,
        releaseContractId: "r",
        baselineDays: 14,
        measurementDays: 14,
      });
      const [measured] = await measureDueExperiments(
        new Date(windows.measurementEnd.getTime() + DAY),
      );
      return measured;
    };

    it("counts a day by the day it is of, and leaves the day of the release out", async () => {
      // Read the morning after the release, and of the day before it.
      await rate("2026-11-08", 0.8);
      await rate("2026-11-09", 0.8, true, "2026-11-11T05:00:00Z");
      await rate("2026-11-10", 0.1, true, "2026-11-11T05:00:00Z");
      await rate("2026-11-11", 0.4);
      await rate("2026-11-12", 0.4);
      const { comparison, verdict } = await judge();
      expect(comparison).toMatchObject({ sampleCountBaseline: 2, sampleCountMeasured: 2 });
      expect(comparison.baseline).toBeCloseTo(0.8);
      expect(comparison.measured).toBeCloseTo(0.4);
      expect(verdict).toBe("improved");
    });

    it("does not take three runs on one day for three days", async () => {
      for (const day of ["2026-11-07", "2026-11-08"]) await rate(day, 0.8, false);
      for (const hour of ["01", "05", "09"])
        await rate("2026-11-12", 0.2, false, `2026-11-12T${hour}:00:00Z`);
      const { comparison, verdict } = await judge();
      expect(comparison).toMatchObject({ sampleCountBaseline: 2, sampleCountMeasured: 1 });
      expect(verdict).toBe("inconclusive");
    });
  });

  it("raises a slow page people leave from this week's reading only", async () => {
    const add = (daysAgo: number, exitRate: number) =>
      ctx.db.execute(sql`
        INSERT INTO page_engagement (client_id, page_path, period, exit_rate, total_pageviews, computed_at)
        VALUES (${clientId}::uuid, '/roofing', ${`d-${daysAgo}`}, ${exitRate}, 100,
                now() - ${daysAgo} * interval '1 day')
      `);
    await ctx.db.execute(sql`
      INSERT INTO web_vitals (client_id, url, source, scope, device, lcp, rating, measured_at)
      VALUES (${clientId}::uuid, 'https://a.example/roofing', 'rum', 'page', 'mobile', 5000, 'poor', now())
    `);
    const raised = () => rows(pageExperienceExtractor.query(clientId));
    await add(30, 0.9);
    expect(await raised()).toEqual([]);
    await add(3, 0.9);
    expect(await raised()).toHaveLength(1);
    // The page recovered: yesterday's reading is the one that counts.
    await add(1, 0.1);
    expect(await raised()).toEqual([]);
  });
});
