/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * The performance loop on a real Postgres: a page that got slower or is poor for
 * visitors becomes one proposal that says why, and the release that ships the fix is
 * judged by the same metric, or not at all when its readings are not its own.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeDb } from "../../src/core/database/index.js";
import { planOpportunity } from "../../src/intelligence/action-planner.js";
import { attributionEntityFromStored } from "../../src/intelligence/lifecycle.js";
import { buildOpportunities } from "../../src/intelligence/opportunity-scorer.js";
import {
  measureDueExperiments,
  openExperiment,
  type TargetMetric,
} from "../../src/intelligence/outcome-attributor.js";
import {
  clsRegressionExtractor,
  extractSignals,
  inpRegressionExtractor,
  lcpRegressionExtractor,
  poorFieldVitalsExtractor,
} from "../../src/intelligence/signal-extractor.js";
import { opportunityFingerprint } from "../../src/intelligence/types.js";
import { vitalMetricOf } from "../../src/intelligence/vitals-comparison.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();
const DAY = 86_400_000;
const VITALS = [
  lcpRegressionExtractor,
  inpRegressionExtractor,
  clsRegressionExtractor,
  poorFieldVitalsExtractor,
];

interface Reading {
  readonly days: number;
  readonly source?: string;
  readonly device?: string;
  readonly scope?: string;
  readonly path?: string;
  readonly lcp?: number;
  readonly inp?: number;
  readonly cls?: number;
  readonly release?: string;
  readonly causes?: Record<string, unknown>;
  readonly samples?: Record<string, number>;
}

describe.skipIf(skip)("the performance loop", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;
  let otherClientId: string;

  const seed = async (rows: readonly Reading[], client = clientId) => {
    for (const row of rows)
      await ctx.db.execute(sql`
        INSERT INTO web_vitals (client_id, url, source, scope, device, status, lcp, inp, cls,
                                percentile, samples, causes, release_contract_id, measured_at)
        VALUES (${client}::uuid, ${`https://live.example${row.path ?? "/roofing"}`},
                ${row.source ?? "psi"}, ${row.scope ?? "page"}, ${row.device ?? "mobile"}, 'measured',
                ${row.lcp ?? null}, ${row.inp ?? null}, ${row.cls ?? null},
                ${row.source && row.source !== "psi" ? 75 : null},
                ${row.samples ? JSON.stringify(row.samples) : null}::jsonb,
                ${row.causes ? JSON.stringify(row.causes) : null}::jsonb,
                ${row.release ?? null}, now() - ${row.days} * interval '1 day')
      `);
  };
  const days = (from: number, to: number, reading: Omit<Reading, "days">): Reading[] =>
    Array.from({ length: from - to + 1 }, (_, i) => ({ ...reading, days: from - i }));

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `live-loop-a-${Date.now()}`);
    otherClientId = await seedClient(ctx.db, `live-loop-b-${Date.now()}`);
  });
  const clear = async () => {
    for (const id of [clientId, otherClientId]) {
      await ctx.db.execute(sql`DELETE FROM web_vitals WHERE client_id = ${id}::uuid`);
      await ctx.db.execute(sql`DELETE FROM intelligence_experiments WHERE client_id = ${id}::uuid`);
    }
  };
  beforeEach(clear);
  afterAll(async () => {
    await clear();
    await dropClient(ctx.db, clientId);
    await dropClient(ctx.db, otherClientId);
    await ctx.pool.end();
    await closeDb();
  });

  const findings = async (client = clientId) => {
    const { signals, failures } = await extractSignals(client, VITALS);
    expect(failures).toEqual([]);
    return signals;
  };

  describe("finds", () => {
    it("a page that got worse, once, with the evidence an operator needs", async () => {
      await seed([
        ...days(9, 5, { source: "rum", lcp: 2100, inp: 100, cls: 0.01 }),
        ...days(9, 5, { lcp: 1900 }),
        {
          days: 0,
          source: "rum",
          lcp: 3900,
          inp: 110,
          cls: 0.02,
          samples: { lcp: 140 },
          causes: { lcp: { element: "main>img", resource: "https://live.example/hero.avif" } },
        },
        { days: 0, lcp: 3000 },
      ]);
      const signals = await findings();
      expect(signals).toHaveLength(1);
      expect(signals[0]).toMatchObject({
        signalType: "lcp_regression",
        entityId: "/roofing",
        severity: "high",
        evidence: {
          metric: "lcp",
          value: 3900,
          previous_value: 2100,
          limit: 2500,
          source: "rum",
          device: "mobile",
          visits: 140,
          cause: { resource: "https://live.example/hero.avif" },
        },
      });
      expect(await findings(otherClientId)).toEqual([]);
    });

    it("slower response and a layout that started to shift, from zero too", async () => {
      await seed([
        ...days(9, 5, { source: "rum", inp: 150, cls: 0 }),
        { days: 0, source: "rum", inp: 320, cls: 0.18 },
      ]);
      expect((await findings()).map((s) => [s.signalType, s.severity])).toEqual([
        ["inp_regression", "high"],
        ["cls_regression", "medium"],
      ]);
    });

    it("no regression in a change too small to see, or one that is still good", async () => {
      await seed([
        ...days(9, 5, { source: "rum", lcp: 1000, cls: 0.09 }),
        { days: 0, source: "rum", lcp: 2000, cls: 0.12 },
      ]);
      expect(await findings()).toEqual([]);
    });

    it("a page poor for visitors, by its worst metric, and never from a lab run or the whole site", async () => {
      await seed([
        { days: 0, source: "crux", lcp: 4400, inp: 900, cls: 0.1 },
        { days: 0, path: "/lab", lcp: 9000 },
        { days: 0, source: "crux", scope: "origin", path: "", lcp: 9000 },
      ]);
      expect((await findings()).map((s) => [s.signalType, s.entityId, s.evidence.metric])).toEqual([
        ["poor_field_vitals", "/roofing", "inp"],
      ]);
    });
  });

  it("makes one proposal per page, in words that carry the evidence", async () => {
    await seed([
      ...days(9, 5, { source: "rum", lcp: 2600 }),
      {
        days: 0,
        source: "rum",
        lcp: 5200,
        causes: { lcp: { resource: "https://live.example/hero.avif" } },
      },
    ]);
    const { opportunities, ungrouped } = buildOpportunities(await findings());
    expect(ungrouped).toEqual([]);
    expect(opportunities).toHaveLength(1);
    const [opportunity] = opportunities;
    if (!opportunity) throw new Error("no opportunity");
    expect(opportunity.description).toContain("Loading (LCP) is 5200 ms, up from 2600 ms");
    expect(opportunity.description).toContain("https://live.example/hero.avif");

    const plan = (openFingerprints: ReadonlySet<string>) =>
      planOpportunity(opportunity, {
        policyState: {
          autonomousActionsPaused: false,
          pauseReason: null,
          dailyLlmBudgetRemaining: 0,
          outreachCapacityRemaining: 0,
          rankingCircuitOpen: false,
        },
        clientActive: true,
        minScore: 20,
        maxActionsPerRun: 5,
        actionsTakenThisRun: 0,
        openFingerprints,
        failedRemedies: new Map(),
      });
    // It needs no model and no provider call, so an exhausted budget does not stop it.
    expect(plan(new Set())).toMatchObject({
      verdict: { decision: "propose_action" },
      proposal: { action: "page_speed_optimization", metadata: { proposalOnly: true } },
    });
    // The page that visitors also leave is the same page and the same remedy.
    const open = opportunityFingerprint(clientId, "page_experience_repair", "/roofing");
    expect(plan(new Set([open])).verdict.decision).toBe("suppress_duplicate");
    expect(vitalMetricOf(opportunity.evidence)).toBe("page_lcp");
    expect(attributionEntityFromStored("page_lcp", { ...opportunity })).toBe("/roofing");
  });

  describe("judges a release", () => {
    const RELEASE = "contract-new";
    const released = () => new Date(Date.now() - 20 * DAY);
    const judge = async (metric: TargetMetric) => {
      await openExperiment({
        clientId,
        decisionId: null,
        actionOutcomeId: null,
        hypothesis: "The change makes the page faster.",
        targetMetric: metric,
        entityType: "page",
        entityId: "/roofing",
        executedAt: released(),
        releaseContractId: RELEASE,
        baselineDays: 14,
        measurementDays: 19,
      });
      const [measured] = await measureDueExperiments();
      return measured;
    };
    const old = { release: "contract-old" };
    const fresh = { release: RELEASE };

    it("improved, on visitors' readings that are wholly of one release each", async () => {
      await seed([
        ...days(27, 21, { source: "rum", inp: 480, ...old }),
        // The window still holds visits from before the release: of no release.
        ...days(19, 14, { source: "rum", inp: 900 }),
        ...days(12, 6, { source: "rum", inp: 180, ...fresh }),
      ]);
      expect(await judge("page_inp")).toMatchObject({
        verdict: "improved",
        comparison: {
          baseline: 480,
          measured: 180,
          basis: {
            source: "rum",
            device: "mobile",
            release: RELEASE,
            previousRelease: "contract-old",
          },
        },
      });
    });

    it("declined, on lab runs when visitors' data is not enough", async () => {
      await seed([
        ...days(27, 21, { lcp: 2000, ...old }),
        ...days(12, 6, { lcp: 3000, ...fresh }),
        { days: 6, source: "rum", lcp: 900, ...fresh },
      ]);
      const measured = await judge("page_lcp");
      expect(measured).toMatchObject({
        verdict: "declined",
        comparison: { basis: { source: "psi" } },
      });
      expect(measured?.learnings).toContain("in psi readings on mobile");
    });

    it("not at all when a later release followed before there was enough to read", async () => {
      await seed([
        ...days(27, 21, { lcp: 3000, ...old }),
        ...days(19, 18, { lcp: 1500, ...fresh }),
        ...days(17, 3, { lcp: 1500, release: "contract-later" }),
      ]);
      expect(await judge("page_lcp")).toMatchObject({ verdict: "inconclusive" });
    });

    it("not at all from another page, device pair, source pair or client", async () => {
      await seed([
        ...days(27, 21, { lcp: 3000, ...old }),
        ...days(12, 6, { lcp: 1500, path: "/other", ...fresh }),
        ...days(12, 6, { lcp: 1500, device: "desktop", ...fresh }),
        ...days(12, 6, { lcp: 1500, source: "crux", ...fresh }),
      ]);
      await seed(days(12, 6, { lcp: 1500, ...fresh }), otherClientId);
      expect(await judge("page_lcp")).toMatchObject({ verdict: "inconclusive" });
    });
  });
});
