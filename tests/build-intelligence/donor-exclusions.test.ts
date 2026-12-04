/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * F-006 (campaign 10): `operator_exclusions` survive qualification AND
 * replacement donor selection, including donors found by later expansion
 * rounds. The client's own domain ranking #1 for every query can never be
 * selected, and competing external sites stay eligible. Recorded-shape SERPs
 * through an in-memory port: no provider call.
 */

import { describe, expect, it, vi } from "vitest";
import {
  type CompetitiveLandscapeRequest,
  createCompetitiveLandscape,
  type DataForSeoOrganicPort,
  isOperatorExcluded,
} from "../../src/build-intelligence/competitive-landscape.js";
import type { OrganicSerpResult } from "../../src/services/dataforseo.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/services/llm.js", () => ({
  getLlmService: () => {
    throw new Error("the competitive landscape must not use an LLM");
  },
}));

const OWN = "https://www.client-b2b.example";

function serp(keyword: string, urls: string[]): OrganicSerpResult {
  return {
    keyword,
    locationName: "United States",
    languageName: "English",
    device: "desktop",
    observedAt: "2026-12-04T00:00:00.000Z",
    serpFeatures: [],
    items: urls.map((url, i) => ({
      rankAbsolute: i + 1,
      rankGroup: i + 1,
      url,
      domain: new URL(url).hostname.replace("www.", ""),
      title: "",
      snippet: "",
    })),
  };
}

/** Own domain at rank 1 on every SERP; `competitors(keyword)` decides the rest. */
class OwnFirstPort implements DataForSeoOrganicPort {
  readonly keywords: string[] = [];
  constructor(private readonly competitors: (keyword: string) => string[]) {}
  async getOrganicSerp(params: { keyword: string }): Promise<OrganicSerpResult> {
    this.keywords.push(params.keyword);
    const slug = encodeURIComponent(params.keyword);
    return serp(params.keyword, [
      `${OWN}/${slug}`,
      ...this.competitors(params.keyword).map((d) => `https://${d}/${slug}`),
    ]);
  }
}

const request = (
  overrides: Partial<CompetitiveLandscapeRequest> = {},
): CompetitiveLandscapeRequest => ({
  client_id: "client-own",
  build_id: "build-own",
  market: {
    niche: "crm consulting",
    country: "United States",
    language: "English",
    device: "desktop",
  },
  seed_queries: [
    { query: "crm transformation", intent: "commercial" },
    { query: "revops consulting", intent: "commercial" },
  ],
  desired_donor_count: 3,
  operator_exclusions: [`${OWN}/`],
  ...overrides,
});

describe("F-006: operator exclusions hold through qualification and replacement", () => {
  it("never selects the own domain ranking #1 everywhere; external competitors stay eligible", async () => {
    const port = new OwnFirstPort(() => [
      "alpha-crm.example",
      "beta-revops.example",
      "gamma-ops.example",
    ]);
    const { artifact } = await createCompetitiveLandscape(request(), { dataForSeo: port });
    const donors = artifact.payload.selected_donors.map((d) => d.domain);
    expect(donors).toEqual(["alpha-crm.example", "beta-revops.example", "gamma-ops.example"]);
    expect(donors).not.toContain("client-b2b.example");
    expect(artifact.payload.exclusions).toContainEqual({
      domain: "client-b2b.example",
      reason: "operator_exclusion",
    });
  });

  it("matches the exclusion however it is written (URL, apex, www, case)", async () => {
    for (const written of [
      "client-b2b.example",
      "WWW.Client-B2B.example",
      "https://client-b2b.example/path",
    ]) {
      const port = new OwnFirstPort(() => [
        "alpha-crm.example",
        "beta-revops.example",
        "gamma-ops.example",
      ]);
      const { artifact } = await createCompetitiveLandscape(
        request({ operator_exclusions: [written] }),
        {
          dataForSeo: port,
        },
      );
      expect(
        artifact.payload.selected_donors.map((d) => d.domain),
        written,
      ).not.toContain("client-b2b.example");
    }
  });

  it("keeps the exclusion when a replacement donor is found by a later expansion round", async () => {
    // Seeds surface only two competitors; the third appears only on expanded queries.
    const seeds = new Set(["crm transformation", "revops consulting"]);
    const port = new OwnFirstPort((keyword) =>
      seeds.has(keyword)
        ? ["alpha-crm.example", "beta-revops.example"]
        : ["alpha-crm.example", "beta-revops.example", "delta-advisory.example"],
    );
    const { artifact, evidence } = await createCompetitiveLandscape(request(), {
      dataForSeo: port,
    });
    expect(evidence.expansion_rounds_used).toBeGreaterThanOrEqual(1);
    const donors = artifact.payload.selected_donors.map((d) => d.domain);
    expect(donors).toEqual(["alpha-crm.example", "beta-revops.example", "delta-advisory.example"]);
    expect(donors).not.toContain("client-b2b.example");
  });

  it("reports insufficiency instead of selecting the excluded own domain to reach the count", async () => {
    const port = new OwnFirstPort(() => ["alpha-crm.example"]);
    await expect(createCompetitiveLandscape(request(), { dataForSeo: port })).rejects.toMatchObject(
      {
        code: "COMPETITIVE_EVIDENCE_INCOMPLETE",
      },
    );
  });
});

describe("F-006 / AUDIT-212-1: an exclusion covers subdomains on label boundaries only", () => {
  it("matches the domain and its subdomains, never a look-alike suffix", () => {
    const excluded = new Set(["client-b2b.example"]);
    expect(isOperatorExcluded("client-b2b.example", excluded)).toBe(true);
    expect(isOperatorExcluded("blog.client-b2b.example", excluded)).toBe(true);
    expect(isOperatorExcluded("eu.shop.client-b2b.example", excluded)).toBe(true);
    expect(isOperatorExcluded("notclient-b2b.example", excluded)).toBe(false);
    expect(isOperatorExcluded("client-b2b.example.attacker.example", excluded)).toBe(false);
  });

  it("keeps a look-alike competitor eligible while the client's subdomain is excluded", async () => {
    const port = new OwnFirstPort(() => [
      "blog.client-b2b.example",
      "notclient-b2b.example",
      "alpha-crm.example",
      "beta-revops.example",
    ]);
    const { artifact } = await createCompetitiveLandscape(request(), { dataForSeo: port });
    const donors = artifact.payload.selected_donors.map((d) => d.domain);
    expect(donors).toContain("notclient-b2b.example");
    expect(
      donors.filter((d) => d.endsWith(".client-b2b.example") || d === "client-b2b.example"),
    ).toEqual([]);
    expect(artifact.payload.exclusions).toContainEqual({
      domain: "blog.client-b2b.example",
      reason: "operator_exclusion",
    });
  });
});
