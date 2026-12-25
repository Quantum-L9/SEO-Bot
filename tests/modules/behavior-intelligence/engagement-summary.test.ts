/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

import { describe, expect, it } from "vitest";
import {
  type EngagementRow,
  landingSegments,
  summarizeEngagement,
} from "../../../src/modules/behavior-intelligence/engagement-summary.js";

const row = (over: Partial<EngagementRow> = {}): EngagementRow => ({
  pagePath: "/services",
  avgTimeOnPage: null,
  avgScrollDepth: null,
  bounceRate: null,
  exitRate: null,
  totalPageviews: 10,
  period: "2026-12-18",
  measuredOn: "2026-12-18",
  sessions: null,
  exits: null,
  exitsAfterAction: null,
  ctaClicks: null,
  formAttempts: null,
  landings: null,
  computedAt: new Date("2026-12-19T05:00:00Z"),
  ...over,
});

describe("summarizeEngagement", () => {
  it("gives one figure per page, weighted by the sessions behind each day", () => {
    const [page, ...rest] = summarizeEngagement([
      row({ sessions: 90, exits: 9, exitsAfterAction: 0, exitRate: 0.1 }),
      // Four sessions are too few for a stored rate; their counts still add up.
      row({ measuredOn: "2026-12-17", sessions: 10, exits: 10, exitsAfterAction: 0 }),
    ]);
    expect(rest).toEqual([]);
    expect(page).toMatchObject({ days: 2, pageviews: 20, sessions: 100 });
    expect(page.exitRate).toBeCloseTo(0.19);
  });

  it("does not hold a visitor who acted and then left against the page", () => {
    const [page] = summarizeEngagement([row({ sessions: 10, exits: 9, exitsAfterAction: 7 })]);
    expect(page.exitRate).toBeCloseTo(0.9);
    expect(page.exitRateWithoutAction).toBeCloseTo(0.2);
  });

  it("reads a day stored several times by the old job once, the newest reading", () => {
    const old = { measuredOn: null, sessions: null };
    const [page] = summarizeEngagement([
      row({ ...old, exitRate: 0.9, computedAt: new Date("2026-12-18T05:00:00Z") }),
      row({ ...old, exitRate: 0.4, computedAt: new Date("2026-12-18T09:00:00Z") }),
    ]);
    expect(page).toMatchObject({ days: 1, pageviews: 10, exitRate: 0.4 });
  });

  it("keeps unknown apart from zero", () => {
    expect(summarizeEngagement([row()])[0]).toMatchObject({
      sessions: null,
      exitRate: null,
      exitRateWithoutAction: null,
      ctaClicks: null,
      scrollPercent: null,
    });
    expect(summarizeEngagement([row({ ctaClicks: 0, avgScrollDepth: 0 })])[0]).toMatchObject({
      ctaClicks: 0,
      scrollPercent: 0,
    });
  });

  it("adds landings up by channel and device", () => {
    const organic = { channel: "Organic Search", device: "Mobile" };
    const [page] = summarizeEngagement([
      row({ landings: [{ ...organic, sessions: 5, acted: 1 }] }),
      row({ measuredOn: "2026-12-17", landings: [{ ...organic, sessions: 7, acted: 0 }] }),
    ]);
    expect(page.landings).toEqual([{ ...organic, sessions: 12, acted: 1 }]);
  });
});

describe("landingSegments", () => {
  it.each([null, "x", {}, [null], [{ sessions: "4", acted: 1 }], [{ sessions: 1, acted: 2 }]])(
    "reads nothing from %j",
    (stored) => expect(landingSegments(stored)).toEqual([]),
  );
});
