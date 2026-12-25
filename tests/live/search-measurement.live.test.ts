/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * What the driver doubles cannot show: the search measurement upserts against
 * their real unique indexes, the outcome report's aggregates in real Postgres,
 * and an `action_outcomes` insert on a database built from the migrations.
 */

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../../src/core/database/index.js", async () => {
  const base = await import("../../src/core/database/schema.js");
  const extensions = await import("../../src/core/database/schema-extensions.js");
  const intelligence = await import("../../src/core/database/schema-intelligence.js");
  return { schema: { ...base, ...extensions, ...intelligence }, getDb: () => live.db };
});

import { actionOutcomes, jobExecutions } from "../../src/core/database/schema.js";
import {
  referringDomainSnapshots,
  searchConsoleDaily,
} from "../../src/core/database/schema-extensions.js";
import {
  DrizzleReferringDomainStore,
  DrizzleSearchConsoleStore,
} from "../../src/modules/search-measurement/store.js";
import { buildOutcomeReport } from "../../src/reporting/outcome-report.js";
import { loadOutcomeReportInput } from "../../src/reporting/outcome-report-data.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();
const period = { from: new Date("2026-12-14T00:00:00Z"), to: new Date("2026-12-21T00:00:00Z") };
const row = (key: string, clicks: number, impressions: number, position: number) => ({
  key,
  clicks,
  impressions,
  ctr: clicks / impressions,
  position,
});

describe.skipIf(skip)("search measurement against real Postgres", () => {
  let ctx: ReturnType<typeof connect>;
  let clientA: string;
  let clientB: string;
  let property: string;
  let target: string;

  beforeAll(async () => {
    ctx = connect();
    live.db = ctx.db;
    const name = `measure-a-${Date.now()}`;
    target = `${name}.example`;
    property = `https://${target}/`;
    clientA = await seedClient(ctx.db, name);
    clientB = await seedClient(ctx.db, `measure-b-${Date.now()}`);
  });

  afterAll(async () => {
    for (const id of [clientA, clientB]) {
      await ctx.db.delete(searchConsoleDaily).where(eq(searchConsoleDaily.clientId, id));
      await ctx.db
        .delete(referringDomainSnapshots)
        .where(eq(referringDomainSnapshots.clientId, id));
      await ctx.db.delete(jobExecutions).where(eq(jobExecutions.clientId, id));
      await ctx.db.delete(actionOutcomes).where(eq(actionOutcomes.clientId, id));
      await dropClient(ctx.db, id);
    }
    await ctx.pool.end();
  });

  it("re-saves a day in place, and the report reads only this client's totals", async () => {
    const store = new DrizzleSearchConsoleStore(ctx.db);
    const day = (clientId: string, date: string, clicks: number, position = 10) =>
      store.saveDay({
        clientId,
        property,
        date,
        // Impressions differ per day, so a plain average of positions is wrong.
        total: row(date, clicks, clicks * 100, position),
        // Longer than a btree entry can hold; the hash is what is indexed.
        pages: [
          row(`${property}?q=${"x".repeat(9000)}`, 1, 10, 30),
          row(property, clicks, clicks * 90, position),
        ],
        queries: [row("roof repair", clicks, clicks * 50, position)],
        fetchedAt: new Date("2026-12-22T11:00:00Z"),
      });
    // Final through Thursday 17 December: windows 11-17 and 4-10 December.
    for (let d = 4; d <= 10; d++) await day(clientA, `2026-12-${String(d).padStart(2, "0")}`, 2);
    for (let d = 11; d <= 16; d++) await day(clientA, `2026-12-${d}`, 1);
    await day(clientA, "2026-12-17", 3);
    await day(clientA, "2026-12-17", 14, 2);
    await day(clientB, "2026-12-15", 99);

    expect(await store.completeDays(clientA, property, "2026-12-16")).toEqual(
      new Set(["2026-12-16", "2026-12-17"]),
    );
    const input = await loadOutcomeReportInput(clientA, period);
    if (!input) throw new Error("client not found");
    const report = buildOutcomeReport(input).searchConsole;
    // (6 x 10 + 14 x 2) / 20 = 4.4; the unweighted average is 8.9.
    expect(report.data).toMatchObject({
      current: { from: "2026-12-11", to: "2026-12-17", days: 7, clicks: 20, averagePosition: 4.4 },
      previous: { from: "2026-12-04", to: "2026-12-10", days: 7, clicks: 14 },
      topQueries: [{ key: "roof repair", clicks: 20, impressions: 1000, averagePosition: 4.4 }],
    });
    expect(report.data?.topPages[0]).toMatchObject({
      key: property,
      clicks: 20,
      averagePosition: 4.4,
    });
    // No PostHog project is mapped to a seeded client, so nothing was asked of it.
    expect(input.leadAttempts).toEqual({ status: "no_data", reason: "project_not_mapped" });
  });

  it("keeps the first snapshot of a day", async () => {
    const store = new DrizzleReferringDomainStore(ctx.db);
    const snapshot = (referringDomains: number) => ({
      clientId: clientA,
      target,
      snapshotDate: "2026-12-20",
      referringDomains,
      backlinks: null,
      domainRank: null,
      observedAt: new Date("2026-12-20T12:00:00Z"),
    });
    await store.save(snapshot(12));
    await store.save(snapshot(13));
    expect(await store.latestSnapshotDate(clientA, target)).toBe("2026-12-20");
    expect(await store.latestSnapshotDate(clientB, target)).toBeNull();
    const input = await loadOutcomeReportInput(clientA, period);
    expect(input?.referringDomains).toEqual({
      target,
      snapshots: [{ snapshotDate: "2026-12-20", referringDomains: 12, backlinks: null }],
    });
  });

  it("stores a week once and repairs only its failed section", async () => {
    const jobs = await import("../../src/reporting/outcome-report-data.js");
    const monday = new Date("2026-12-21T07:00:00Z");
    const tuesday = new Date("2026-12-22T07:00:00Z");
    const metadata = async () => {
      const rows = await ctx.db
        .select({ metadata: jobExecutions.metadata })
        .from(jobExecutions)
        .where(eq(jobExecutions.clientId, clientA));
      expect(rows).toHaveLength(1);
      return rows[0]?.metadata as { failedSections: string[]; repairedAt?: string };
    };
    expect(await jobs.persistOutcomeSnapshot(clientA, period, monday)).toEqual({
      created: true,
      repaired: [],
    });
    const repair = () =>
      jobs.persistOutcomeSnapshot(clientA, period, tuesday, { repairOnly: true });
    expect((await repair()).repaired).toEqual([]);
    expect((await metadata()).repairedAt).toBeUndefined();

    await ctx.db.execute(
      sql`UPDATE job_executions SET metadata = jsonb_set(metadata, '{failedSections}', '["leads"]') WHERE client_id = ${clientA}::uuid`,
    );
    // Two repairs at once: the row is written by one of them.
    const both = await Promise.all([repair(), repair()]);
    expect(both.map((r) => r.repaired.length).sort()).toEqual([0, 1]);
    expect(await metadata()).toMatchObject({
      failedSections: [],
      repairedAt: tuesday.toISOString(),
    });
  });

  it("accepts an outcome row, which names every declared column", async () => {
    await ctx.db.insert(actionOutcomes).values({
      clientId: clientA,
      module: "behavior-intelligence",
      action: "weekly_insights_generated",
      executedAt: new Date(),
    });
    const count = await ctx.db.execute(
      sql`SELECT count(*)::int AS n FROM action_outcomes WHERE client_id = ${clientA}::uuid AND memory_record_id IS NULL`,
    );
    expect((count as unknown as { rows: { n: number }[] }).rows[0]?.n).toBe(1);
  });
});
