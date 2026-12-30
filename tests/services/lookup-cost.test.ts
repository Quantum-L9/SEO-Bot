/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { describe, expect, it } from "vitest";
import { lookupCost } from "../../src/services/lookup-cost.js";

describe("what looking a client up costs at most", () => {
  /**
   * The ledger of the rehearsal of 2026-12-30: rankings 0.0400, competitor analysis 0.5831,
   * plans 0.0394, link prospects 0.1980, for ten terms of priority high.
   */
  it("is no less than the ledger counted for ten terms, and close to it", () => {
    const { dailyUsd, dearestDayUsd, monthlyUsd } = lookupCost(10, "high");
    const day = 0.04 + 0.5831 + 0.0394;
    const month = (7 * 0.04 + 0.5831 + 0.0394 + 0.198) * (52 / 12);
    expect(dailyUsd).toBeCloseTo(0.04, 6);
    expect(dearestDayUsd).toBeGreaterThanOrEqual(day);
    expect(dearestDayUsd).toBeLessThan(day * 1.05);
    expect(monthlyUsd).toBeGreaterThanOrEqual(month);
    expect(monthlyUsd).toBeLessThan(month * 1.05);
  });

  it("leaves the weekly competitor analysis out below priority high", () => {
    expect(lookupCost(10, "medium").dailyUsd).toBe(lookupCost(10, "high").dailyUsd);
    expect(lookupCost(10, "medium").monthlyUsd).toBeLessThan(lookupCost(10, "high").monthlyUsd / 2);
    expect(lookupCost(10, "critical")).toEqual(lookupCost(10, "high"));
  });

  it("is nothing without a term", () => {
    expect(lookupCost(0, "high")).toEqual({ dailyUsd: 0, dearestDayUsd: 0, monthlyUsd: 0 });
  });
});
