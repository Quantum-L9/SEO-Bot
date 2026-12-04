/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 10 independent audit of SEO-Bot PR #212 (head 207d0d3), research
 * intelligence F-003..F-006, against docs/campaign-10/RESEARCH_INTELLIGENCE_SPEC.md.
 * Recorded-shape SERPs through an in-memory port: no provider call. The auditor
 * adds tests only; the builder repairs the cause.
 */

import { describe, expect, it, vi } from "vitest";
import {
  type CompetitiveLandscapeRequest,
  createCompetitiveLandscape,
  type DataForSeoOrganicPort,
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

function serp(keyword: string, urls: string[]): OrganicSerpResult {
  return {
    keyword,
    locationName: "United States",
    languageName: "English",
    device: "desktop",
    observedAt: "2026-12-04T00:00:00.000Z",
    serpFeatures: [],
    questions: [],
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

class RecordingPort implements DataForSeoOrganicPort {
  readonly keywords: string[] = [];
  constructor(private readonly urlsFor: (keyword: string) => string[]) {}
  async getOrganicSerp(params: { keyword: string }): Promise<OrganicSerpResult> {
    this.keywords.push(params.keyword);
    return serp(params.keyword, this.urlsFor(params.keyword));
  }
}

const COMPETITORS = ["alpha-crm.example", "beta-revops.example", "gamma-ops.example"];

function base(overrides: Partial<CompetitiveLandscapeRequest> = {}): CompetitiveLandscapeRequest {
  return {
    client_id: "client-audit",
    build_id: "build-audit",
    market: { niche: "crm consulting", country: "United States", language: "English" },
    seed_queries: [
      { query: "crm transformation", intent: "commercial" },
      { query: "revops consulting", intent: "commercial" },
    ],
    desired_donor_count: 3,
    ...overrides,
  } as CompetitiveLandscapeRequest;
}

describe("AUDIT-212-1: an operator exclusion covers the excluded site's own subdomains", () => {
  // F-006: "the own domain at rank 1 cannot be selected". The client's own site
  // ranks #1 from a subdomain of the excluded domain (blog., shop., app.).
  // Exclusions are matched by exact canonical host only, so blog.<own> is
  // qualified and selected as a donor even though the operator excluded <own>.
  it("blog.<excluded> ranking #1 is never a donor", async () => {
    const port = new RecordingPort((keyword) => {
      const slug = encodeURIComponent(keyword);
      return [
        `https://blog.client-b2b.example/${slug}`,
        ...COMPETITORS.map((d) => `https://${d}/${slug}`),
      ];
    });
    const { artifact } = await createCompetitiveLandscape(
      base({ operator_exclusions: ["client-b2b.example"] }),
      { dataForSeo: port },
    );
    const donors = artifact.payload.selected_donors.map((d) => d.domain);
    expect(donors.filter((d) => d.endsWith("client-b2b.example"))).toEqual([]);
  });
});

describe("AUDIT-212-2: navigation labels are never searched, however the caller spells them", () => {
  // F-003: "It never searches navigation labels." The research context names
  // the labels ("About Us", "Contact"), but a caller seed is dropped only when
  // it equals a label exactly. "About" and "Contact us" are the same navigation
  // labels and are searched, then expanded ("about company", "best contact us").
  it("caller seeds that are a navigation label's words are dropped", async () => {
    const port = new RecordingPort((keyword) => {
      const slug = encodeURIComponent(keyword);
      return COMPETITORS.map((d) => `https://${d}/${slug}`);
    });
    await createCompetitiveLandscape(
      base({
        seed_queries: [
          { query: "About", intent: "commercial" },
          { query: "Contact us", intent: "commercial" },
        ],
        research_context: {
          schema: "l9.research-context/v1",
          offers: ["CRM implementation"],
          audience: ["mid-market CFOs"],
          business_facts: [],
          routes: [
            { route_id: "about", purpose: "who we are and how we work", label: "About Us" },
            { route_id: "contact", purpose: "book a consultation", label: "Contact" },
          ],
          service_area_model: "national",
        },
      }),
      { dataForSeo: port },
    ).catch(() => undefined);
    const navigational = port.keywords.filter((k) => /\b(about|contact)\b/.test(k));
    expect(navigational).toEqual([]);
  });
});
