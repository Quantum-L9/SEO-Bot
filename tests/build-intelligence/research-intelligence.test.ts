/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 10 research intelligence, SEO-Bot side (F-003, F-004, F-005).
 * Spec: docs/campaign-10/RESEARCH_INTELLIGENCE_SPEC.md. Recorded SERP shapes
 * only; no provider or model is called.
 */

import {
  type CompetitiveLandscapeResearchContext,
  RESEARCH_CONTEXT_SCHEMA,
  type SEOContentBlueprintRoute,
} from "@quantum-l9/bot-interop";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CompetitiveLandscapeRequest,
  createCompetitiveLandscape,
  type DataForSeoOrganicPort,
  resetFailedSerpFingerprints,
} from "../../src/build-intelligence/competitive-landscape.js";
import {
  buildResearchSeedPortfolio,
  expandPortfolio,
  expansionPolicyFor,
  labelSignature,
  type QueryPortfolio,
} from "../../src/build-intelligence/query-portfolio.js";
import { createSEOContentBlueprint } from "../../src/build-intelligence/seo-content-blueprint.js";
import { DataForSeoTaskError, type OrganicSerpResult } from "../../src/services/dataforseo.js";
import type { LlmService } from "../../src/services/llm.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const CAPTURED_AT = "2026-11-20T14:05:00.000Z";

function serp(
  keyword: string,
  domains: string[],
  questions: OrganicSerpResult["questions"] = [],
): OrganicSerpResult {
  return {
    keyword,
    locationName: "United States",
    languageName: "English",
    device: "desktop",
    observedAt: CAPTURED_AT,
    serpFeatures: [],
    items: domains.map((domain, i) => ({
      rankAbsolute: i + 1,
      rankGroup: i + 1,
      url: `https://${domain}/${encodeURIComponent(keyword)}`,
      domain,
      title: "",
      snippet: "",
    })),
    questions,
  };
}

/** Records every searched keyword; answers from a map, else from a fallback. */
class RecordingPort implements DataForSeoOrganicPort {
  readonly keywords: string[] = [];
  constructor(
    private readonly answer: (keyword: string) => OrganicSerpResult | Error = (keyword) =>
      serp(keyword, ["co-01.com"]),
  ) {}
  async getOrganicSerp(params: { keyword: string }): Promise<OrganicSerpResult> {
    this.keywords.push(params.keyword);
    const result = this.answer(params.keyword);
    if (result instanceof Error) throw result;
    return result;
  }
}

/** Every query returns the same `count` qualifying companies: the cohort never grows. */
function thinPort(count: number): RecordingPort {
  return new RecordingPort((keyword) =>
    serp(
      keyword,
      Array.from({ length: count }, (_, i) => `co-${String(i + 1).padStart(2, "0")}.com`),
    ),
  );
}

const MARKET = { niche: "crm consulting", country: "United States", language: "English" };

type Route = CompetitiveLandscapeResearchContext["routes"][number];

function route(route_id: string, purpose: string, label: string): Route {
  return { route_id, purpose, label };
}

function researchContext(
  base: Omit<CompetitiveLandscapeResearchContext, "schema">,
  overrides: Partial<CompetitiveLandscapeResearchContext>,
): CompetitiveLandscapeResearchContext {
  return { schema: RESEARCH_CONTEXT_SCHEMA, ...base, ...overrides };
}

const nationalB2b = (overrides: Partial<CompetitiveLandscapeResearchContext> = {}) =>
  researchContext(
    {
      offers: ["CRM Transformation", "AI RevOps"],
      audience: ["B2B SaaS companies"],
      business_facts: [{ key: "delivery", value: "remote engagements" }],
      routes: [
        route("home", "primary landing", "Home"),
        route("about", "company background", "About"),
        route("contact", "contact form", "Contact"),
        route("crm", "CRM transformation programmes", "CRM Transformation"),
        route("revops", "AI RevOps services", "AI RevOps"),
      ],
      service_area_model: "national",
    },
    overrides,
  );

const localService = (overrides: Partial<CompetitiveLandscapeResearchContext> = {}) =>
  researchContext(
    {
      offers: ["Roof Repair", "Metal Roofing"],
      audience: ["homeowners"],
      business_facts: [{ key: "service_area", value: "Travis County" }],
      routes: [
        route("home", "primary landing", "Home"),
        route("services", "roof repair and metal roofing", "Services"),
        route("contact", "request a quote", "Contact Us"),
      ],
      service_area_model: "local",
    },
    overrides,
  );

function request(
  context: CompetitiveLandscapeResearchContext,
  extra: Partial<CompetitiveLandscapeRequest> = {},
): CompetitiveLandscapeRequest {
  return {
    client_id: "client-1",
    build_id: "build-1",
    market: MARKET,
    research_context: context,
    desired_donor_count: 3,
    ...extra,
  } as CompetitiveLandscapeRequest;
}

const MARKET_INTENT = /\bcontractor\b|\bnear me\b|\bunited states\b/;

beforeEach(() => {
  resetFailedSerpFingerprints();
});

describe("F-003: research seeds come from the client's offers, audience and routes", () => {
  it("national B2B services: offer and offer × audience seeds, related to route purposes", async () => {
    const port = thinPort(3);
    const { evidence } = await createCompetitiveLandscape(request(nationalB2b()), {
      dataForSeo: port,
    });
    expect(port.keywords).toEqual([
      "crm transformation",
      "ai revops",
      "crm transformation for b2b saas companies",
      "ai revops for b2b saas companies",
    ]);
    const seeds = evidence.query_provenance.filter((entry) => entry.origin === "seed");
    expect(seeds.map((entry) => [entry.query, entry.rule, entry.related_route_ids])).toEqual([
      ["crm transformation", "offer", ["crm"]],
      ["ai revops", "offer", ["revops"]],
      ["crm transformation for b2b saas companies", "offer_audience", ["crm"]],
      ["ai revops for b2b saas companies", "offer_audience", ["revops"]],
    ]);
  });

  it("local service: offer and offer × audience seeds", async () => {
    const port = thinPort(3);
    await createCompetitiveLandscape(request(localService()), { dataForSeo: port });
    expect(port.keywords.slice(0, 4)).toEqual([
      "roof repair",
      "metal roofing",
      "roof repair for homeowners",
      "metal roofing for homeowners",
    ]);
  });

  it("never searches a navigation label sent as a seed, and records why", async () => {
    const port = thinPort(3);
    const { evidence } = await createCompetitiveLandscape(
      request(nationalB2b(), {
        seed_queries: [
          { query: "About", intent: "commercial" },
          { query: " contact ", intent: "commercial" },
          { query: "Home", intent: "commercial" },
          { query: "salesforce migration partner", intent: "commercial" },
        ],
      }),
      { dataForSeo: port },
    );
    for (const label of ["about", "contact", "home"]) {
      expect(port.keywords).not.toContain(label);
    }
    expect(port.keywords).toContain("salesforce migration partner");
    expect(evidence.dropped_seeds).toEqual([
      { query: "about", reason: "navigation_label", route_id: "about" },
      { query: "contact", reason: "navigation_label", route_id: "contact" },
      { query: "home", reason: "navigation_label", route_id: "home" },
    ]);
  });

  it("keeps a declared offer even when a page is labelled with the same words", async () => {
    const port = thinPort(3);
    await createCompetitiveLandscape(request(nationalB2b()), { dataForSeo: port });
    expect(port.keywords).toContain("crm transformation");
  });

  it("caps derived seeds and is deterministic", async () => {
    const context = nationalB2b({
      offers: Array.from({ length: 20 }, (_, i) => `offer ${i + 1}`),
      audience: Array.from({ length: 10 }, (_, i) => `audience ${i + 1}`),
    });
    const a = await createCompetitiveLandscape(request(context), { dataForSeo: thinPort(3) });
    resetFailedSerpFingerprints();
    const b = await createCompetitiveLandscape(request(context), { dataForSeo: thinPort(3) });
    expect(a.evidence.seed_query_count).toBe(12);
    expect(a.artifact.integrity.payload_digest).toBe(b.artifact.integrity.payload_digest);
  });
});

describe("F-003 / AUDIT-212-2: navigation labels match however they are spelled", () => {
  it("one signature per label, independent of case, punctuation, filler words and plural", () => {
    expect(labelSignature("About")).toBe(labelSignature("About Us"));
    expect(labelSignature("Contact us")).toBe(labelSignature("Contact"));
    expect(labelSignature("ABOUT-US!")).toBe(labelSignature("about"));
    expect(labelSignature("Our Services")).toBe(labelSignature("Service"));
    expect(labelSignature("Case Studies")).toBe(labelSignature("case study"));
    expect(labelSignature("Us")).toBeNull();
  });

  it("drops near-match caller seeds and keeps an offer phrase that contains a label word", async () => {
    const port = thinPort(3);
    const { evidence } = await createCompetitiveLandscape(
      request(
        nationalB2b({
          routes: [
            route("about", "who we are", "About Us"),
            route("contact", "book a consultation", "Contact"),
            route("services", "what we deliver", "Services"),
          ],
        }),
        {
          seed_queries: [
            { query: "About", intent: "commercial" },
            { query: "Contact us!", intent: "commercial" },
            { query: "our service", intent: "commercial" },
            { query: "contact center CRM transformation", intent: "commercial" },
          ],
        },
      ),
      { dataForSeo: port },
    );
    expect(port.keywords).toContain("contact center crm transformation");
    expect(
      port.keywords.filter((k) => ["about", "contact us!", "our service"].includes(k)),
    ).toEqual([]);
    expect(evidence.dropped_seeds.map((d) => [d.query, d.route_id])).toEqual([
      ["about", "about"],
      ["contact us!", "contact"],
      ["our service", "services"],
    ]);
  });

  it("keeps a declared offer containing a label word", async () => {
    const port = thinPort(3);
    await createCompetitiveLandscape(
      request(nationalB2b({ offers: ["Contact Center CRM Transformation"] })),
      { dataForSeo: port },
    );
    expect(port.keywords[0]).toBe("contact center crm transformation");
  });
});

describe("F-004: contractor and near-me expansions only where market intent supports them", () => {
  async function expandToCeiling(context: CompetitiveLandscapeResearchContext) {
    const port = thinPort(2);
    const result = await createCompetitiveLandscape(request(context), {
      dataForSeo: port,
    }).catch((error: unknown) => error);
    return { port, result };
  }

  it("remote-first B2B: no contractor, near-me or location query, intent-neutral ones still run", async () => {
    const { port } = await expandToCeiling(nationalB2b({ service_area_model: "remote_first" }));
    expect(port.keywords.filter((keyword) => MARKET_INTENT.test(keyword))).toEqual([]);
    expect(port.keywords).toContain("crm transformation company");
    expect(port.keywords).toContain("crm transformation cost");
  });

  it("national B2B: no contractor, near-me or location query", async () => {
    const { port } = await expandToCeiling(nationalB2b({ service_area_model: "national" }));
    expect(port.keywords.filter((keyword) => MARKET_INTENT.test(keyword))).toEqual([]);
    expect(port.keywords).toContain("crm transformation services");
    expect(port.keywords).toContain("best ai revops");
  });

  it("an undeclared service area runs intent-neutral expansions only and records it as unknown", async () => {
    const context = nationalB2b();
    delete context.service_area_model;
    const port = thinPort(2);
    const error = await createCompetitiveLandscape(request(context), { dataForSeo: port }).catch(
      (caught: unknown) => caught,
    );
    expect(port.keywords.filter((keyword) => MARKET_INTENT.test(keyword))).toEqual([]);
    expect(error).toMatchObject({ code: "COMPETITIVE_EVIDENCE_INCOMPLETE" });
  });

  it("records the service-area model on every expansion it allowed", () => {
    for (const model of ["remote_first", "local", undefined] as const) {
      const context = nationalB2b({ service_area_model: model });
      if (model === undefined) delete context.service_area_model;
      const policy = expansionPolicyFor(context);
      let portfolio: QueryPortfolio | null = buildResearchSeedPortfolio(context).portfolio;
      let last: QueryPortfolio = portfolio;
      while (portfolio) {
        last = portfolio;
        portfolio = expandPortfolio(portfolio, MARKET, policy);
      }
      const expansions = last.provenance.filter((entry) => entry.origin === "expansion");
      expect(expansions.length).toBeGreaterThan(0);
      expect(new Set(expansions.map((entry) => entry.service_area_model))).toEqual(
        new Set([model ?? "unknown"]),
      );
    }
    expect(expansionPolicyFor(undefined)).toEqual({ mode: "legacy" });
  });

  it("local service: contractor, location and near-me expansions run", async () => {
    const { port } = await expandToCeiling(localService());
    expect(port.keywords).toContain("roof repair contractor");
    expect(port.keywords).toContain("roof repair near me");
    expect(port.keywords).toContain("roof repair united states");
  });

  it("regional service: the same market-intent expansions run", async () => {
    const { port } = await expandToCeiling(localService({ service_area_model: "regional" }));
    expect(port.keywords).toContain("roof repair contractor");
    expect(port.keywords).toContain("roof repair near me");
  });

  it("state-based service: searched for by place, not as a contractor or near me", async () => {
    const { port } = await expandToCeiling(localService({ service_area_model: "state_based" }));
    expect(port.keywords).toContain("roof repair united states");
    expect(port.keywords.filter((keyword) => /contractor|near me/.test(keyword))).toEqual([]);
  });

  it("a request without research_context is unchanged: every rule runs, no model recorded", async () => {
    const port = thinPort(2);
    await createCompetitiveLandscape(
      {
        client_id: "client-1",
        build_id: "build-1",
        market: MARKET,
        seed_queries: [{ query: "crm consulting", intent: "commercial" }],
        desired_donor_count: 3,
      },
      { dataForSeo: port },
    ).catch(() => undefined);
    expect(port.keywords).toEqual([
      "crm consulting",
      "crm consulting company",
      "crm consulting contractor",
      "crm consulting services",
      "crm consulting united states",
      "crm consulting near me",
      "crm consulting cost",
      "crm consulting quote",
      "best crm consulting",
    ]);
  });
});

describe("F-005: observed SERP questions carry through landscape and blueprint", () => {
  const PAA = [
    { kind: "people_also_ask" as const, text: "What does a CRM transformation cost?" },
    { kind: "people_also_ask" as const, text: "How long does a CRM migration take?" },
    { kind: "related_search" as const, text: "crm transformation roadmap" },
  ];

  function questionPort(): RecordingPort {
    return new RecordingPort((keyword) =>
      serp(
        keyword,
        ["co-01.com", "co-02.com", "co-03.com"],
        keyword === "crm transformation" ? PAA : [],
      ),
    );
  }

  it("keeps each question with its query, source and capture time", async () => {
    const { artifact } = await createCompetitiveLandscape(request(nationalB2b()), {
      dataForSeo: questionPort(),
    });
    expect(artifact.payload.question_evidence).toEqual({
      status: "observed",
      items: PAA.map((question, i) => ({
        question_id: `q1-pq${i + 1}`,
        text: question.text,
        kind: question.kind,
        query_id: "q1",
        query: "crm transformation",
        source: "dataforseo",
        captured_at: CAPTURED_AT,
      })),
    });
  });

  it("reports none_observed when every SERP was read and none carried questions", async () => {
    const { artifact } = await createCompetitiveLandscape(request(nationalB2b()), {
      dataForSeo: thinPort(3),
    });
    expect(artifact.payload.question_evidence).toEqual({ status: "none_observed", items: [] });
  });

  it("never presents provider unavailability as observed", async () => {
    const failing = new RecordingPort((keyword) =>
      keyword === "ai revops"
        ? new DataForSeoTaskError("task failed")
        : serp(
            keyword,
            ["co-01.com", "co-02.com", "co-03.com"],
            keyword === "crm transformation" ? PAA : [],
          ),
    );
    const { artifact } = await createCompetitiveLandscape(request(nationalB2b()), {
      dataForSeo: failing,
    });
    expect(artifact.payload.question_evidence?.status).toBe("provider_unavailable");
    expect(artifact.payload.question_evidence?.items).toHaveLength(3);

    resetFailedSerpFingerprints();
    const silent = new RecordingPort((keyword) => {
      const result = serp(keyword, ["co-01.com", "co-02.com", "co-03.com"]);
      delete result.questions;
      return result;
    });
    const second = await createCompetitiveLandscape(request(nationalB2b()), {
      dataForSeo: silent,
    });
    expect(second.artifact.payload.question_evidence).toEqual({
      status: "provider_unavailable",
      items: [],
    });
  });

  function blueprintRoute(primaryQuery: string): SEOContentBlueprintRoute {
    return {
      route_id: "crm",
      path: "/crm-transformation/",
      search_intent: { primary: "hire a CRM partner", secondary: [], journey_stage: "commercial" },
      targets: { primary_query: primaryQuery, supporting_queries: [], topics: [], entities: [] },
      requirements: [
        {
          requirement_id: "r1",
          target_slots: ["primary_offer"],
          placement: "FIRST_MATCH",
          required_topics: ["migration"],
          required_entities: [],
          questions: [],
          proof_needed: [],
          required: true,
        },
        {
          requirement_id: "r2",
          target_slots: ["objection_handling"],
          placement: "FIRST_MATCH",
          required_topics: ["timeline"],
          required_entities: [],
          questions: ["Will my sales team lose data?"],
          proof_needed: [],
          required: true,
        },
      ],
      competitive_gaps: [],
      internal_links: [],
      aeo_geo: { answer_targets: [], schema_requirements: [] },
      metadata: { title_requirements: [], description_requirements: [] },
      forbidden_claims: [],
      acceptance_tests: [],
    };
  }

  function fakeLlm(route: SEOContentBlueprintRoute): LlmService {
    let call = 0;
    return {
      strategizeJson: async (args: { validate: (value: unknown) => unknown }) => {
        call += 1;
        if (call === 1) {
          return args.validate({
            routes: [
              {
                route_id: route.route_id,
                primary_query: route.targets.primary_query,
                primary_intent: route.search_intent.primary,
                journey_stage: route.search_intent.journey_stage,
              },
            ],
          });
        }
        return args.validate({ routes: [route] });
      },
    } as unknown as LlmService;
  }

  const pages = {
    async getPageContent() {
      return { wordCount: 800, headings: 6, images: 3, internalLinks: 10, externalLinks: 2 };
    },
  };

  /** Landscape from the PAA SERP, then a blueprint whose route targets `primaryQuery`. */
  async function blueprintFor(primaryQuery: string) {
    const { artifact: landscape } = await createCompetitiveLandscape(request(nationalB2b()), {
      dataForSeo: questionPort(),
    });
    return createSEOContentBlueprint(
      {
        client_id: "client-1",
        build_id: "build-1",
        competitive_landscape: landscape,
        routes: [{ route_id: "crm", path: "/crm-transformation/", purpose: "CRM programmes" }],
        business_facts: [],
      },
      { llm: fakeLlm(blueprintRoute(primaryQuery)), dataForSeo: pages },
    );
  }

  it("a mocked SERP with organic plus PAA items reaches the consuming route plan", async () => {
    const blueprint = await blueprintFor("crm transformation");
    expect(blueprint.payload.question_evidence_status).toBe("observed");
    const [first, second] = blueprint.payload.routes[0]?.requirements ?? [];
    // Carried on the requirement that holds inferred questions, never merged into them.
    expect(first?.observed_questions).toBeUndefined();
    expect(second?.questions).toEqual(["Will my sales team lose data?"]);
    expect(second?.observed_questions).toEqual(
      PAA.map((question, i) => ({
        question_id: `q1-pq${i + 1}`,
        text: question.text,
        kind: question.kind,
        query: "crm transformation",
        source: "dataforseo",
        captured_at: CAPTURED_AT,
      })),
    );
  });

  it("a route whose queries carried no question gets none; the status still reports coverage", async () => {
    const blueprint = await blueprintFor("ai revops");
    expect(blueprint.payload.question_evidence_status).toBe("observed");
    for (const requirement of blueprint.payload.routes[0]?.requirements ?? []) {
      expect(requirement.observed_questions).toBeUndefined();
    }
  });
});
