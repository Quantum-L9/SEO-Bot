/* L9_META
 * layer: test
 * role: intelligence_unit_test
 * status: active
 */

/** What the growth findings refuse to say, and what they say when they speak (ADR-0028). */

import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/config.js", () => ({ getConfig: () => ({}) }));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/core/database/index.js", () => ({ getDb: () => ({}), schema: {} }));

import { requiresSiteRelease } from "../../src/intelligence/action-effects.js";
import { PLAN_TEMPLATES } from "../../src/intelligence/action-planner.js";
import { landingWithoutActionExtractor } from "../../src/intelligence/behavior-signal.js";
import { countWithinChance, withinChance } from "../../src/intelligence/growth-comparison.js";
import { buildOpportunities } from "../../src/intelligence/opportunity-scorer.js";
import { judgeComparison, summarizeExperiment } from "../../src/intelligence/outcome-attributor.js";
import {
  searchClickDeclineExtractor,
  searchCtrGapExtractor,
  searchNearPageOneExtractor,
} from "../../src/intelligence/search-signal.js";

const CLIENT = "3f1b0c4e-8a2d-4f6b-9c1e-2a7d5b3e9f04";
const WINDOW = { window_start: "2026-11-24", window_end: "2026-12-21" };
function raised<T>(signal: T | null): T {
  if (signal === null) throw new Error("no finding was raised");
  return signal;
}
const gap = (over = {}) =>
  searchCtrGapExtractor.mapRow(
    {
      ...WINDOW,
      path: "/a",
      clicks: "10",
      impressions: "1000",
      position: "3",
      ctr: "0.01",
      peer_ctr: "0.05",
      peer_pages: "4",
      ...over,
    },
    CLIENT,
  );
const decline = (over = {}) =>
  searchClickDeclineExtractor.mapRow(
    {
      ...WINDOW,
      previous_start: "2026-10-27",
      path: "/a",
      clicks: "40",
      clicks_before: "100",
      rest_clicks: "1000",
      rest_clicks_before: "1000",
      ...over,
    },
    CLIENT,
  );
const landing = (over = {}) =>
  landingWithoutActionExtractor.mapRow(
    {
      ...WINDOW,
      page_path: "/a",
      sessions: "400",
      acted: "2",
      peer_sessions: "900",
      peer_acted: "90",
      by_device: [
        { device: "Mobile", sessions: 300, acted: 0 },
        { device: "Desktop", sessions: 100, acted: 2 },
      ],
      ...over,
    },
    CLIENT,
  );

describe("a click rate below the client's own pages", () => {
  it("is raised with the numbers and days an operator needs", () => {
    const { opportunities } = buildOpportunities([raised(gap())]);
    expect(opportunities[0]).toMatchObject({
      opportunityType: "search_snippet_improvement",
      targetUrl: "/a",
      targetKeyword: null,
    });
    expect(opportunities[0].description).toContain("1.0% of people");
    expect(opportunities[0].description).toContain("5.0% on 4 other pages");
    expect(opportunities[0].description).toContain("2026-11-24 to 2026-12-21");
  });

  it.each([
    ["it is not half as low", { ctr: "0.03" }],
    ["there are too few pages to compare with", { peer_pages: "2" }],
    ["no peer has a rate", { peer_ctr: null }],
    ["the row is malformed", { impressions: "many" }],
  ])("is not raised when %s", (_why, over) => expect(gap(over)).toBeNull());
});

describe("a fall in clicks", () => {
  it("is raised when the rest of the site did not fall", () => {
    expect(decline()).toMatchObject({ severity: "medium", confidence: 0.8 });
  });

  it.each([
    ["the rest of the site fell as well", { rest_clicks: "500" }],
    ["it is small", { clicks: "80" }],
    ["there were hardly any clicks before", { clicks: "4", clicks_before: "20" }],
  ])("is not raised when %s", (_why, over) => expect(decline(over)).toBeNull());

  it("says so when there is nothing to compare with", () => {
    const signal = raised(decline({ rest_clicks: "1", rest_clicks_before: "3" }));
    expect(signal.confidence).toBeLessThan(0.8);
    expect(buildOpportunities([signal]).opportunities[0].description).toContain(
      "too few clicks to compare with",
    );
  });

  it("is one opportunity with the same page's place past page one, not two", () => {
    const near = raised(
      searchNearPageOneExtractor.mapRow(
        { ...WINDOW, path: "/a/", clicks: "9", impressions: "900", position: "12" },
        CLIENT,
      ),
    );
    expect(buildOpportunities([raised(decline()), near]).opportunities).toHaveLength(1);
  });
});

describe("visitors from Google who do nothing", () => {
  it("names the devices and what was not seen", () => {
    const { description } = buildOpportunities([raised(landing())]).opportunities[0];
    expect(description).toContain("2 of 400 visits");
    expect(description).toContain("Mobile 0 of 300, Desktop 2 of 100");
    expect(description).toContain("are not seen");
    expect(description).not.toMatch(/\bleads?\b/);
  });

  it.each([
    [
      "no page of the site has an action, which is a tracking question",
      { peer_acted: "0", acted: "0" },
    ],
    ["the page does as well as half the others", { acted: "25" }],
    ["too few people landed on it", { sessions: "40", acted: "0" }],
    ["there is no other landing page", { peer_sessions: null, peer_acted: null }],
  ])("is not raised when %s", (_why, over) => expect(landing(over)).toBeNull());
});

describe("the new remedies", () => {
  it("are site changes judged by what they were found by, never by a rank", () => {
    for (const type of [
      "search_snippet_improvement",
      "search_page_improvement",
      "landing_action_improvement",
    ] as const) {
      const template = PLAN_TEMPLATES[type] as NonNullable<(typeof PLAN_TEMPLATES)[typeof type]>;
      expect(requiresSiteRelease(template.action)).toBe(true);
      expect(template.targetMetric).not.toBe("serp_position");
      expect(template.requiresLlm).toBe(false);
    }
  });

  it("give no verdict while another explanation stands, and name it", () => {
    const comparison = {
      baseline: 0.01,
      measured: 0.05,
      delta: 0.04,
      sampleCountBaseline: 12,
      sampleCountMeasured: 27,
      confounder: "its average position moved from 9.0 to 3.0",
    };
    const rules = { lowerIsBetter: false, minSamples: 10, minRelativeChange: 0.1 };
    expect(judgeComparison(comparison, rules)).toBe("inconclusive");
    expect(judgeComparison({ ...comparison, confounder: undefined }, rules)).toBe("improved");
    expect(
      summarizeExperiment({
        hypothesis: "h",
        targetMetric: "page_search_ctr",
        entityId: "/a",
        verdict: "inconclusive",
        comparison,
      }),
    ).toContain("moved from 9.0 to 3.0");
  });

  it("say what followed a release and never that it was the cause", () => {
    const comparison = {
      baseline: 1,
      measured: 2,
      delta: 1,
      sampleCountBaseline: 12,
      sampleCountMeasured: 27,
    };
    for (const verdict of ["improved", "declined", "unchanged"] as const) {
      const text = summarizeExperiment({
        hypothesis: "h.",
        targetMetric: "page_search_clicks",
        entityId: "/a",
        verdict,
        comparison,
      });
      expect(text).toContain("does not prove the change caused it");
      expect(text).not.toMatch(/CONFIRMED|REFUTED|NO EFFECT/);
    }
  });

  it("tells chance from a difference in counts over windows of different length", () => {
    expect(countWithinChance([32, 12], [54, 27])).toBe(true);
    expect(countWithinChance([60, 12], [324, 27])).toBe(false);
  });

  it("tells chance from a difference", () => {
    expect(withinChance([3, 100], [5, 100])).toBe(true);
    expect(withinChance([3, 100], [20, 100])).toBe(false);
    expect(withinChance([0, 0], [20, 100])).toBe(true);
  });
});
