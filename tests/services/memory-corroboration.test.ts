/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * "Corroborated" is a claim about evidence: two results agree, and neither is the
 * other one again. The promoter groups outcomes whose learnings read alike, and
 * learnings read alike most easily when they quote the same measurement.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { withProps } from "../support/with-props.js";

const DAY = 86_400_000;
const CLIENT = "3f1b0c4e-8a2d-4f6b-9c1e-2a7d5b3e9f04";
const RELEASED_AT = new Date("2026-08-01T10:00:00Z");

const state = vi.hoisted(() => ({
  outcomes: [] as Record<string, unknown>[],
  updates: [] as Record<string, unknown>[],
  promotions: [] as Record<string, unknown>[],
  writes: [] as Record<string, unknown>[],
}));

vi.mock("@quantum-l9/graphiti-memory-client", () => ({
  GraphitiMemoryClient: class {
    writeOutcome = async (input: Record<string, unknown>) => {
      state.writes.push(input);
      return { status: "accepted", record_id: `written-${state.writes.length}` };
    };
    promoteLearning = async (input: Record<string, unknown>) => {
      state.promotions.push(input);
    };
  },
  renderHydration: () => "",
}));

vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    L9_MEMORY_MODE: "required",
    L9_MEMORY_URL: "https://memory.invalid",
    L9_MEMORY_TOKEN: "placeholder",
    INTELLIGENCE_MEASUREMENT_DAYS: 28,
  }),
}));

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

vi.mock("../../src/core/database/index.js", async (importOriginal) => {
  const { schema } = await importOriginal<typeof import("../../src/core/database/index.js")>();
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const rows = table === schema.actionOutcomes ? state.outcomes : [];
          return withProps(Promise.resolve(rows), { limit: async () => rows });
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          state.updates.push(values);
        },
      }),
    }),
  };
  return { getDb: () => db, schema };
});

import { promoteMeasuredOutcomes } from "../../src/services/memory.js";

/** A measured improvement, already recorded in memory as `record-<n>`. */
function outcome(n: number, daysLater: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `outcome-${n}`,
    clientId: CLIENT,
    module: "serp-intelligence",
    action: "meta_title_update",
    executedAt: new Date(RELEASED_AT.getTime() + daysLater * DAY),
    learnings: "CONFIRMED: serp_position on roof repair improved: 9 → 3 (Δ -6).",
    memoryRecordId: `record-${n}`,
    ...overrides,
  };
}

beforeEach(() => {
  state.outcomes = [];
  state.updates = [];
  state.promotions = [];
  state.writes = [];
});

describe("promoteMeasuredOutcomes", () => {
  it("does not let one release corroborate itself", async () => {
    state.outcomes = [outcome(1, 0), outcome(2, 0)];
    await expect(promoteMeasuredOutcomes()).resolves.toMatchObject({ promoted: 0 });
    expect(state.promotions).toEqual([]);
    expect(state.updates).toEqual([]);
  });

  it("does not count releases judged on the same days as two results", async () => {
    // A day apart, the 28-day windows share 27 days of rankings.
    state.outcomes = [outcome(1, 0), outcome(2, 1), outcome(3, 27)];
    await expect(promoteMeasuredOutcomes()).resolves.toMatchObject({ promoted: 0 });
  });

  it("promotes on two independent releases, and claims no more support than that", async () => {
    state.outcomes = [outcome(3, 28), outcome(2, 0), outcome(1, 1)];
    await expect(promoteMeasuredOutcomes()).resolves.toMatchObject({ promoted: 1 });

    expect(state.promotions).toHaveLength(1);
    expect(state.promotions[0]).toMatchObject({
      recordId: "record-2",
      supportingRecordIds: ["record-3"],
      testSuccessCount: 2,
      reason: expect.stringContaining("2 matching measurements from independent releases"),
    });
    // The third is covered by this promotion and is not left to pair up later.
    expect(state.updates).toHaveLength(3);
  });

  it("still needs the results to match", async () => {
    state.outcomes = [outcome(1, 0), outcome(2, 40, { action: "faq_content_add" })];
    await expect(promoteMeasuredOutcomes()).resolves.toMatchObject({ promoted: 0 });
  });

  it("keeps a failure as something to avoid, and never promotes it", async () => {
    const learnings = "REFUTED: serp_position on roof repair moved the wrong way: 3 → 9 (Δ 6).";
    const failure = { success: false, learnings, memoryRecordId: null };
    state.outcomes = [outcome(1, 0, failure), outcome(2, 60, failure)];

    expect(await promoteMeasuredOutcomes()).toEqual({ recorded: 2, promoted: 0, failed: 0 });
    expect(state.promotions).toEqual([]);
    for (const write of state.writes) {
      expect(write.predicate).toBe("seo_prevention:meta_title_update");
      expect(write.tags).toContain("prevention");
      expect(write.tags).not.toContain("measured-outcome");
      expect(JSON.parse(String(write.content))).toMatchObject({
        kind: "failed_seo_remedy",
        do_not_repeat: true,
        success: false,
        learnings,
      });
    }
  });
});
