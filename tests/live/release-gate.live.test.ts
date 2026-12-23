/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * The release stamp is validated twice: once in TypeScript when a row is used,
 * once in SQL so that waiting rows never take a sweep's LIMIT. Unit tests can
 * only show that each half is written down. This runs both over the same values
 * on real Postgres, because the ways they drift apart are Postgres's own: a cast
 * that raises, an AND evaluated out of order, a NULL that is neither true nor
 * false.
 *
 * Reads and writes only the tenant it seeds. It does not call the sweep itself,
 * which works across every tenant in the database.
 */

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actionLog } from "../../src/core/database/schema-extensions.js";
import { requiresSiteRelease } from "../../src/intelligence/action-effects.js";
import {
  readReleaseStamp,
  releaseStampedBy,
  requiresSiteReleaseSql,
} from "../../src/intelligence/release-stamp.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();

const NOW = new Date("2026-12-20T00:00:00Z");
const stamp = (contractId: unknown, releasedAt: unknown) => ({
  release: { contractId, releasedAt },
});

/** Metadata values and whether a sweep at NOW may treat them as released. */
const STAMPS: readonly [label: string, metadata: unknown, ready: boolean][] = [
  ["a UTC instant with milliseconds", stamp("rel-1", "2026-12-01T10:00:00.000Z"), true],
  ["a UTC instant without a fraction", stamp("rel-1", "2026-12-01T10:00:00Z"), true],
  ["a numeric offset", stamp("rel-1", "2026-12-01T10:00:00+02:00"), true],
  ["a leap day that exists", stamp("rel-1", "2024-02-29T10:00:00Z"), true],
  ["a release still in the future", stamp("rel-1", "2026-12-21T00:00:00Z"), false],
  ["a leap day that does not exist", stamp("rel-1", "2026-02-29T10:00:00Z"), false],
  ["a day that does not exist", stamp("rel-1", "2026-11-31T10:00:00Z"), false],
  ["a date without a time", stamp("rel-1", "2026-12-01"), false],
  ["an instant without a zone", stamp("rel-1", "2026-12-01T10:00:00"), false],
  ["text that is not a date", stamp("rel-1", "yesterday"), false],
  ["a numeric instant", stamp("rel-1", 1_764_583_200_000), false],
  ["no instant", { release: { contractId: "rel-1" } }, false],
  ["a blank contract id", stamp("  ", "2026-12-01T10:00:00Z"), false],
  ["a numeric contract id", stamp(7, "2026-12-01T10:00:00Z"), false],
  ["no contract id", { release: { releasedAt: "2026-12-01T10:00:00Z" } }, false],
  ["a release that is a string", { release: "rel-1" }, false],
  ["a release that is null", { release: null }, false],
  ["no release", { keyword: "roof repair" }, false],
  ["empty metadata", {}, false],
  ["null metadata", null, false],
];

describe.skipIf(skip)("release stamp predicates on real Postgres", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `live-release-${Date.now()}`);
  });

  afterAll(async () => {
    await ctx.db.delete(actionLog).where(eq(actionLog.clientId, clientId));
    await dropClient(ctx.db, clientId);
    await ctx.pool.end();
  });

  async function insertRow(action: string, metadata: unknown): Promise<string> {
    const [row] = await ctx.db
      .insert(actionLog)
      .values({
        clientId,
        module: "serp-intelligence",
        action,
        description: "d",
        rationale: "r",
        triggeredBy: "live-test",
        riskLevel: "low",
        reversible: true,
        status: "approved",
        metadata,
      })
      .returning({ id: actionLog.id });
    return row.id;
  }

  it("agrees with the typed reader on every shape, and raises on none", async () => {
    const labels = new Map<string, string>();
    for (const [label, metadata] of STAMPS) {
      labels.set(await insertRow("meta_title_update", metadata), label);
    }

    // One statement over all of them: a cast that raised on one bad row would
    // take the whole sweep down with it.
    const rows = await ctx.db
      .select({ id: actionLog.id, metadata: actionLog.metadata })
      .from(actionLog)
      .where(and(eq(actionLog.clientId, clientId), releaseStampedBy(actionLog.metadata, NOW)));

    const expected = STAMPS.filter(([, , ready]) => ready).map(([label]) => label);
    expect(rows.map((row) => labels.get(row.id)).sort()).toEqual([...expected].sort());

    for (const [label, metadata, ready] of STAMPS) {
      const read = readReleaseStamp(metadata);
      expect(read !== null && new Date(read.releasedAt) <= NOW, label).toBe(ready);
    }
  });

  it("classifies site changes in SQL exactly as the typed predicate does", async () => {
    const cases: [string, unknown][] = [
      ["meta_title_update", {}],
      ["meta_title_update", null],
      ["an_action_nobody_classified", {}],
      ["outreach_email_send", {}],
      ["outreach_email_send", null],
      ["outreach_email_send", { proposalOnly: true }],
      ["outreach_email_send", { proposalOnly: "true" }],
    ];
    for (const [action, metadata] of cases) {
      const id = await insertRow(action, metadata);
      const [row] = await ctx.db
        .select({
          needsRelease: sql<boolean>`${requiresSiteReleaseSql(actionLog.action, actionLog.metadata)}`,
        })
        .from(actionLog)
        .where(eq(actionLog.id, id));
      expect(row.needsRelease, `${action} ${JSON.stringify(metadata)}`).toBe(
        requiresSiteRelease(action, metadata),
      );
    }
  });
});
