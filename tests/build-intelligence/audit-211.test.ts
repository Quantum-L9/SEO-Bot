/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 10 independent audit of SEO-Bot PR #211 (head 76c293c), content
 * intelligence, against docs/campaign-10/CONTENT_INTELLIGENCE_SPEC.md and the
 * F-005 interface it consumes (bot-interop 1.8.0). Recorded-shape SERPs and a
 * fake LLM only; no provider call. The auditor adds tests only.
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
import { createSEOContentBlueprint } from "../../src/build-intelligence/seo-content-blueprint.js";
import {
  faqProvenance,
  questionEvidenceFromBlueprint,
} from "../../src/build-intelligence/structured-content-faq.js";
import { DataForSeoTaskError, type OrganicSerpResult } from "../../src/services/dataforseo.js";
import type { LlmService } from "../../src/services/llm.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const CAPTURED_AT = "2026-11-20T14:05:00.000Z";
const PAA = [
  { kind: "people_also_ask" as const, text: "What does a CRM transformation cost?" },
  { kind: "people_also_ask" as const, text: "How long does a CRM migration take?" },
];

function serp(keyword: string, questions: OrganicSerpResult["questions"]): OrganicSerpResult {
  return {
    keyword,
    locationName: "United States",
    languageName: "English",
    device: "desktop",
    observedAt: CAPTURED_AT,
    serpFeatures: [],
    items: ["co-01.com", "co-02.com", "co-03.com"].map((domain, i) => ({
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

/** One query's SERP cannot be read; another carries real PAA questions. */
const partialOutage: DataForSeoOrganicPort = {
  async getOrganicSerp({ keyword }: { keyword: string }) {
    if (keyword === "ai revops") throw new DataForSeoTaskError("task failed");
    return serp(keyword, keyword === "crm transformation" ? PAA : []);
  },
};

const context: CompetitiveLandscapeResearchContext = {
  schema: RESEARCH_CONTEXT_SCHEMA,
  offers: ["CRM Transformation", "AI RevOps"],
  audience: [],
  business_facts: [],
  routes: [{ route_id: "crm", purpose: "CRM transformation programmes", label: "CRM" }],
  service_area_model: "national",
};

const route: SEOContentBlueprintRoute = {
  route_id: "crm",
  path: "/crm-transformation/",
  search_intent: { primary: "hire a CRM partner", secondary: [], journey_stage: "commercial" },
  targets: {
    primary_query: "crm transformation",
    supporting_queries: [],
    topics: [],
    entities: [],
  },
  requirements: [
    {
      requirement_id: "r1",
      target_slots: ["faq"],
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
} as unknown as SEOContentBlueprintRoute;

function fakeLlm(): LlmService {
  let call = 0;
  return {
    strategizeJson: async (args: { validate: (value: unknown) => unknown }) => {
      call += 1;
      if (call === 1) {
        return args.validate({
          routes: [
            {
              route_id: "crm",
              primary_query: "crm transformation",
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

beforeEach(() => resetFailedSerpFingerprints());

describe("AUDIT-211-1: the F-005 hand-off survives a partial provider outage", () => {
  // The research lane (#212) keeps the questions it did read when another query
  // failed: the landscape is `provider_unavailable` WITH items, and the
  // blueprint attaches them as `observed_questions` under
  // question_evidence_status "provider_unavailable". questionEvidenceFromBlueprint
  // refuses exactly that shape (QUESTION_EVIDENCE_INVALID), so one failed SERP
  // query stops content generation for the whole site. The producer and the
  // consumer of the same bot-interop 1.8.0 fields disagree.
  //
  // CTO ruling (2026-12-04): fix in #211. Under provider_unavailable, the
  // observed_questions from the queries that succeeded remain genuine
  // observations and keep their provenance; the evidence is marked partial
  // (its status stays provider_unavailable), nothing is synthesized, and
  // generation continues. Amended by the auditor at 1144cac to encode the
  // ruling; the previous assertion ("nothing labelled observed") contradicted it.
  it("a provider_unavailable blueprint is consumed; questions actually read keep observed provenance, marked partial", async () => {
    const { artifact: landscape } = await createCompetitiveLandscape(
      {
        client_id: "client-1",
        build_id: "build-1",
        market: { niche: "crm consulting", country: "United States", language: "English" },
        research_context: context,
        desired_donor_count: 3,
      } as CompetitiveLandscapeRequest,
      { dataForSeo: partialOutage },
    );
    expect(landscape.payload.question_evidence?.status).toBe("provider_unavailable");

    const blueprint = await createSEOContentBlueprint(
      {
        client_id: "client-1",
        build_id: "build-1",
        competitive_landscape: landscape,
        routes: [{ route_id: "crm", path: "/crm-transformation/", purpose: "CRM programmes" }],
        business_facts: [],
      },
      {
        llm: fakeLlm(),
        dataForSeo: {
          async getPageContent() {
            return { wordCount: 800, headings: 6, images: 3, internalLinks: 10, externalLinks: 2 };
          },
        },
      },
    );
    expect(blueprint.payload.question_evidence_status).toBe("provider_unavailable");

    const evidence = questionEvidenceFromBlueprint(blueprint.payload);
    const provenance = faqProvenance(
      {
        route_id: "crm",
        faqs: [{ question: PAA[0].text, answer: "From the verified scope only." }],
      } as never,
      evidence,
    );
    // Partial, never upgraded: the evidence keeps its provider_unavailable status.
    expect(evidence.status).toBe("provider_unavailable");
    // A question actually read from the successful query keeps its provenance.
    expect(provenance.items.map((item) => item.provenance)).toEqual([
      {
        kind: "observed",
        question_id: expect.any(String),
        observation_kind: "people_also_ask",
        query: "crm transformation",
        source: "dataforseo",
        captured_at: CAPTURED_AT,
      },
    ]);
    // Nothing is synthesized: an FAQ asking a question no query returned is inferred.
    const unread = faqProvenance(
      {
        route_id: "crm",
        faqs: [{ question: "Do you offer weekend support plans?", answer: "From the scope." }],
      } as never,
      evidence,
    );
    expect(unread.items.map((item) => item.provenance.kind)).toEqual(["inferred"]);
  });
});
