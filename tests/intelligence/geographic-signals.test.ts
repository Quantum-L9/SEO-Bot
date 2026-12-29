/* L9_META
 * layer: test
 * role: intelligence_unit_test
 * status: active
 */

/**
 * Findings about places (ADR-0025): each belongs to a market the client declared,
 * asks for an existing page, and never invents an office or a new page.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/config.js", () => ({ getConfig: () => ({}) }));
vi.mock("../../src/core/database/index.js", () => ({ getDb: () => ({}), schema: {} }));

import { planOpportunity } from "../../src/intelligence/action-planner.js";
import { buildOpportunities } from "../../src/intelligence/opportunity-scorer.js";
import { marketOfOpportunity } from "../../src/intelligence/outcome-attributor.js";
import { defaultPolicyState } from "../../src/intelligence/policy-engine.js";
import {
  localCompetitorExtractor,
  marketVisibilityExtractor,
  rankingPageExtractor,
  statesNamedIn,
  undeclaredPlaceExtractor,
} from "../../src/intelligence/signal-extractor.js";
import type { ScoredOpportunity, SignalCandidate } from "../../src/intelligence/types.js";

const CLIENT = "3f1b0c4e-8a2d-4f6b-9c1e-2a7d5b3e9f04";
const TN = "tennessee,united states|english|desktop";
const KY = "kentucky,united states|english|desktop";
const NATIONAL = "united states|english|desktop";

const geography = (over: Record<string, unknown> = {}) => ({
  schema: "l9.client-geography/v1",
  service_area_model: "state_based",
  countries: ["US"],
  primary_state: "TN",
  states_served: ["TN", "KY"],
  service_areas: [],
  physical_locations: [],
  source_refs: [],
  ...over,
});
const weak = (over: Record<string, unknown> = {}) =>
  marketVisibilityExtractor.mapRow(
    {
      keyword: "cancer insurance",
      market_key: KY,
      checks: "3",
      best_position: null,
      target_page: "/cancer-insurance",
      geography: geography(),
      competitors: ["rival.example"],
      ...over,
    },
    CLIENT,
  );
const only = (signal: SignalCandidate | null): ScoredOpportunity => {
  const [opportunity] = buildOpportunities(signal ? [signal] : []).opportunities;
  if (!opportunity) throw new Error("no opportunity formed");
  return opportunity;
};
const plan = (opportunity: ScoredOpportunity) =>
  planOpportunity(opportunity, {
    policyState: { ...defaultPolicyState(), dailyLlmBudgetRemaining: 10 },
    clientActive: true,
    minScore: 20,
    maxActionsPerRun: 5,
    actionsTakenThisRun: 0,
    openFingerprints: new Set(),
    failedRemedies: new Map(),
  });

describe("weak visibility in a declared place", () => {
  it("names the place, the market and the page to improve", () => {
    expect(weak()).toMatchObject({
      entityId: "cancer insurance in Kentucky",
      severity: "high",
      groupKey: "/cancer-insurance",
      evidence: { market_key: KY, place: "Kentucky", primary_market: false, best_position: null },
    });
  });

  it.each([
    ["a place the client does not declare", { market_key: "texas,united states|english|desktop" }],
    ["a client that declared no geography", { geography: null }],
    [
      "a whole country",
      { market_key: NATIONAL, geography: geography({ service_area_model: "national" }) },
    ],
    [
      "a remote-first client",
      { market_key: NATIONAL, geography: geography({ service_area_model: "remote_first" }) },
    ],
    ["a keyword without a page", { target_page: null, url: null }],
    ["a position on the first page", { best_position: "9" }],
    ["a single check", { checks: "1" }],
  ])("says nothing about %s", (_label, over) => {
    expect(weak(over)).toBeNull();
  });

  it("keeps two places of one keyword apart, in one proposal for their page", () => {
    const signals = [weak(), weak({ market_key: TN })].filter((s) => s !== null);
    expect(new Set(signals.map((s) => s.fingerprint)).size).toBe(2);
    const { opportunities } = buildOpportunities(signals);
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0]?.description).toContain("Places: Kentucky; Tennessee.");
  });

  it("proposes improving that page, for an operator to approve", () => {
    const { proposal, execution } = plan(only(weak()));
    expect(proposal).toMatchObject({
      action: "content_rewrite",
      metadata: {
        proposalOnly: true,
        keyword: "cancer insurance",
        clientUrl: "/cancer-insurance",
      },
    });
    expect(proposal?.description).toContain("Do not add a page per place");
    expect(proposal?.description).toContain("do not name an office that was not declared");
    expect(execution?.requiresApproval).toBe(true);
  });

  it("is measured later in the market it was found in", () => {
    expect(marketOfOpportunity(only(weak()))).toBe(KY);
    // The primary market needs no name, and wins when both are weak.
    expect(marketOfOpportunity(only(weak({ market_key: TN })))).toBeNull();
    const both = [weak(), weak({ market_key: TN })].filter((s) => s !== null);
    expect(marketOfOpportunity(buildOpportunities(both).opportunities[0])).toBeNull();
    // An opportunity recorded without a market.
    expect(marketOfOpportunity({ targetKeyword: "x", evidence: {} })).toBeNull();
  });
});

describe("competitors in local results", () => {
  it("names the surface, so a pack is never read as an organic position", () => {
    const row = {
      keyword: "roof repair",
      surface: "local_pack",
      market_key: TN,
      checks: "3",
      target_page: "/roof-repair",
      geography: geography(),
      competitors: ["a.example", "b.example"],
    };
    expect(localCompetitorExtractor.mapRow(row, CLIENT)).toMatchObject({
      entityId: "roof repair in Tennessee (local pack)",
      evidence: {
        surface: "local_pack",
        outcome: "absent",
        competitors: ["a.example", "b.example"],
      },
    });
    const maps = localCompetitorExtractor.mapRow({ ...row, surface: "maps" }, CLIENT);
    expect(maps?.entityId).toContain("(Google Maps)");
  });
});

describe("another page than the declared one", () => {
  const ranked = (urls: string[], over: Record<string, unknown> = {}) =>
    rankingPageExtractor.mapRow(
      {
        keyword: "roof repair",
        market_key: TN,
        target_page: "/roof-repair",
        geography: geography(),
        urls,
        ...over,
      },
      CLIENT,
    );

  it("needs the same other page every time, in the primary market", () => {
    const blog = "https://client.example/blog/";
    expect(ranked([blog, blog])).toMatchObject({
      groupKey: "/roof-repair",
      evidence: { page_path: "/roof-repair", ranking_page: "/blog" },
    });
    expect(ranked([blog, "https://client.example/roof-repair"])).toBeNull();
    expect(ranked([blog, "https://client.example/"])).toBeNull();
    expect(ranked([blog])).toBeNull();
    expect(ranked([blog, blog], { market_key: KY })).toBeNull();
    const declared = "https://client.example/roof-repair/";
    expect(ranked([declared, declared])).toBeNull();
  });
});

describe("a keyword that names a state the client does not declare", () => {
  it("reads whole state names only", () => {
    expect(statesNamedIn("insurance in West Virginia and Ohio")).toEqual(["OH", "WV"]);
    expect(statesNamedIn("kansas city roofer")).toEqual([]);
    expect(statesNamedIn("washington dc lawyer")).toEqual([]);
    expect(statesNamedIn("in or me")).toEqual([]);
  });

  const claim = (keyword: string, over: Record<string, unknown> = {}) =>
    undeclaredPlaceExtractor.mapRow({ keyword, geography: geography(over) }, CLIENT);

  it("goes to the operator, and proposes no change", () => {
    const decision = plan(only(claim("dental insurance florida")));
    expect(decision.opportunity.description).toContain('"dental insurance florida"');
    expect(decision.verdict.decision).toBe("run_diagnostic");
    expect(decision.proposal).toBeNull();
  });

  it("is silent for a declared state and for a client that serves every state", () => {
    expect(claim("dental insurance kentucky")).toBeNull();
    expect(claim("dental insurance florida", { service_area_model: "national" })).toBeNull();
    expect(claim("dental insurance florida", { service_area_model: "remote_first" })).toBeNull();
  });
});
