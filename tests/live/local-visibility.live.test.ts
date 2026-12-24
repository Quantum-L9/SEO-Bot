/* L9_META
 * layer: test
 * role: live_local_visibility
 * status: active
 */

/**
 * Local results on the migrated schema (ADR-0026): what the module writes is
 * stored apart from organic rankings, and Postgres refuses a contradictory row.
 */

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, schema } from "../../src/core/database/index.js";
import {
  localClient,
  recordLocalVisibility,
} from "../../src/modules/serp-intelligence/local-visibility.js";
import type { LocalListing } from "../../src/services/local-results.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();

const place = (location_name: string) => ({
  location_name,
  language_name: "English",
  device: "desktop" as const,
});
const listing = (position: number, domain: string): LocalListing => ({
  position,
  title: domain,
  domain,
  cid: null,
  rating: null,
  reviews: null,
});

describe.skipIf(skip)("local visibility", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `live-local-${Date.now()}`);
  });

  afterAll(async () => {
    await dropClient(ctx.db, clientId);
    await ctx.pool.end();
    await closeDb();
  });

  it("stores each city's result apart, and nothing for a surface that was not read", async () => {
    const client = await localClient(clientId, "client.example");
    const record = (city: string, listings: LocalListing[] | null) =>
      recordLocalVisibility(client, {
        keyword: "roof repair",
        surface: "local_pack",
        market: place(`${city},North Carolina,United States`),
        primary: city === "Charlotte",
        listings,
      });
    await record("Charlotte", [listing(1, "rival.example"), listing(2, "client.example")]);
    await record("Gastonia", [listing(1, "rival.example")]);
    await record("Concord", null);
    const rows = await ctx.db
      .select()
      .from(schema.localVisibility)
      .where(eq(schema.localVisibility.clientId, clientId))
      .orderBy(schema.localVisibility.locationName);
    expect(rows.map((r) => [r.locationName.split(",")[0], r.outcome, r.position])).toEqual([
      ["Charlotte", "ranked", 2],
      ["Gastonia", "absent", null],
    ]);
    const organic = await ctx.db
      .select()
      .from(schema.serpRankings)
      .where(eq(schema.serpRankings.clientId, clientId));
    expect(organic).toEqual([]);
  });

  it.each([
    ["a ranking without a position", "local_pack", "ranked", null],
    ["an absence with a position", "local_pack", "absent", 3],
    ["an unknown outcome", "local_pack", "lost", null],
    ["organic results", "organic", "ranked", 1],
  ])("refuses %s", async (_label, surface, outcome, position) => {
    await expect(
      ctx.db.execute(sql`
        INSERT INTO local_visibility (client_id, keyword, surface, market_key, location_name,
          language_name, device, primary_market, outcome, position)
        VALUES (${clientId}::uuid, 'k', ${surface}, 'm', 'l', 'English', 'desktop', true,
          ${outcome}, ${position})
      `),
    ).rejects.toThrow();
  });
});
