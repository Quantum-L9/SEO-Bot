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
  return { schema: { ...base, ...extensions }, getDb: () => live.db };
});

import { actionOutcomes } from "../../src/core/database/schema.js";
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
      await ctx.db.delete(actionOutcomes).where(eq(actionOutcomes.clientId, id));
      await dropClient(ctx.db, id);
    }
    await ctx.pool.end();
  });

  it("re-saves a day in place, and the report reads only this client's totals", async () => {
    const store = new DrizzleSearchConsoleStore(ctx.db);
    const day = (clientId: string, date: string, clicks: number) =>
      store.saveDay({
        clientId,
        property,
        date,
        total: row(date, clicks, 100, 10),
        // Longer than a btree entry can hold; the hash is what is indexed.
        pages: [row(`${property}?q=${"x".repeat(9000)}`, 1, 10, 30), row(property, clicks, 90, 8)],
        queries: [row("roof repair", clicks, 50, 5)],
        fetchedAt: new Date("2026-12-22T11:00:00Z"),
      });
    await day(clientA, "2026-12-15", 3);
    await day(clientA, "2026-12-15", 5);
    await day(clientA, "2026-12-16", 7);
    await day(clientA, "2026-12-08", 2);
    await day(clientB, "2026-12-15", 99);

    expect(await store.completeDays(clientA, property, "2026-12-14")).toEqual(
      new Set(["2026-12-15", "2026-12-16"]),
    );
    const input = await loadOutcomeReportInput(clientA, period);
    if (!input) throw new Error("client not found");
    const report = buildOutcomeReport(input).searchConsole;
    expect(report.data).toMatchObject({
      current: { days: 2, clicks: 12, impressions: 200, averagePosition: 10 },
      previous: { days: 1, clicks: 2 },
      topQueries: [{ key: "roof repair", clicks: 12, impressions: 100, averagePosition: 5 }],
    });
    expect(report.data?.topPages[0]).toMatchObject({ key: property, clicks: 12 });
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
    expect(input?.referringDomains.snapshots).toEqual([
      { snapshotDate: "2026-12-20", referringDomains: 12, backlinks: null },
    ]);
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
