/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/** A site's ids come from its row in real Postgres, and its limits hold for all of them. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../../src/core/database/index.js", async () => {
  const schema = await import("../../src/core/database/schema.js");
  return { schema, getDb: () => live.db, closeDb: async () => {} };
});

import { dataForSeoSpendGate } from "../../src/build-intelligence/provider-spend.js";
import { scheduledSpend } from "../../src/services/scheduled-dataforseo.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();
const LIMITS = { monthlyUsd: 20, weeklyUsd: 7, globalMonthlyUsd: 31, dailyUsd: 1 };

describe.skipIf(skip)("one spending total per registered site", () => {
  let ctx: ReturnType<typeof connect>;
  let dir = "";
  let site = "";
  let other = "";
  const canonical = `site-spend-${Date.now()}`;
  const reserve = async (clientId: string, usd: number) =>
    dataForSeoSpendGate({ clientId, buildId: "b", dir, ceilings: LIMITS }).reserve("/x", usd);
  /** What a Website-Bot handoff does to a site that was added by hand. */
  const register = () =>
    ctx.db.execute(
      sql`UPDATE clients SET config = jsonb_build_object('canonicalClientId', ${canonical}::text) WHERE id = ${site}::uuid`,
    );

  beforeAll(() => {
    ctx = connect();
    live.db = ctx.db;
  });
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "site-spend-live-"));
    site = await seedClient(ctx.db, `${canonical}-a`);
    other = await seedClient(ctx.db, `${canonical}-b`);
  });
  afterEach(async () => {
    await dropClient(ctx.db, site);
    await dropClient(ctx.db, other);
    rmSync(dir, { recursive: true, force: true });
  });
  afterAll(() => ctx.pool.end());

  it("counts both ids of a registered site, in both directions", async () => {
    await register();
    await reserve(canonical, 0.6);
    await expect(reserve(site, 0.5)).rejects.toThrow(/DAILY_SPEND_CAP/);
    await reserve(site, 0.3);
    await expect(reserve(canonical, 0.2)).rejects.toThrow(/DAILY_SPEND_CAP/);
    await reserve(other, 1);
  });

  it("gives no second allowance when a site is registered after it spent", async () => {
    await reserve(site, 0.9);
    await register();
    await expect(reserve(canonical, 0.2)).rejects.toThrow(/DAILY_SPEND_CAP/);
  });

  it("holds one limit for Perplexity and DataForSEO together", async () => {
    vi.stubEnv("DAILY_SPEND_CAP", "1");
    vi.stubEnv("DEFAULT_CLIENT_MONTHLY_BUDGET", "20");
    vi.stubEnv("DEFAULT_CLIENT_WEEKLY_CEILING", "7");
    vi.stubEnv("GLOBAL_MONTHLY_HARD_CEILING", "31");
    await register();
    // The job of a registered site, as the scheduler queues it.
    const job = { clientId: site, clientConfig: { canonicalClientId: canonical } };
    const perplexity = scheduledSpend("perplexity", job, "aeo:check-citations", { dir });
    await reserve(site, 0.96);
    await expect(perplexity.reserve("/v1/agent", 0.05)).rejects.toThrow(
      /DAILY_SPEND_CAP.*Perplexity/,
    );
    perplexity.settle(await perplexity.reserve("/v1/agent", 0.04), 0.01);
    await reserve(site, 0.03);
    await expect(reserve(canonical, 0.01)).rejects.toThrow(/DAILY_SPEND_CAP/);
    vi.unstubAllEnvs();
  });

  it("counts a build from before the site had a row, under the id it was sent", async () => {
    await reserve(canonical, 0.9);
    await register();
    await expect(reserve(site, 0.2)).rejects.toThrow(/DAILY_SPEND_CAP/);
  });
});
