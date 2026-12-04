/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

/**
 * research_context on POST /api/build-intelligence/competitive-landscape
 * (bot-interop 1.8.0, campaign 10 F-003). The producer is mocked; this file
 * covers request validation and what reaches the producer.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    OPERATOR_API_KEY: "op-key",
    SEO_BOT_API_KEY: "machine-key",
    TRUST_PROXY: false,
    DASHBOARD_ALLOWED_ORIGINS: undefined,
  }),
}));

vi.mock("../../src/build-intelligence/competitive-landscape.js", async () => {
  const actual =
    await vi.importActual<typeof import("@quantum-l9/bot-interop")>("@quantum-l9/bot-interop");
  const artifact = actual.sealIntelligenceArtifact({
    artifact_type: "competitive_landscape",
    client_id: "client-1",
    build_id: "build-1",
    producer: { repo: "SEO-Bot", version: "2.1.0" },
    payload: {
      schema: actual.WEBSITE_INTELLIGENCE_SCHEMAS.competitiveLandscape,
      market: {
        niche: "crm consulting",
        country: "United States",
        language: "English",
        device: "desktop",
      },
      query_portfolio: [],
      observations: [],
      domains: [],
      selected_donors: [{ domain: "a.com", aggregate_visibility: 1, observation_ids: ["o1"] }],
      exclusions: [],
      evidence_complete: true,
      ranking_llm_calls: 0,
    },
  });
  return {
    createCompetitiveLandscape: vi.fn(async () => ({
      artifact,
      evidence: {
        seed_query_count: 1,
        final_query_count: 1,
        expansion_rounds_used: 0,
        expansion_round_ceiling: 3,
        expansion_query_ceiling: 24,
        expansion_ceiling_reached: false,
        query_provenance: [],
        serp_observation_count: 1,
        candidate_domain_count: 1,
        qualified_candidate_count: 1,
        unknown_candidate_count: 0,
        excluded_candidate_count: 0,
        selected_donor_count: 1,
        qualification_ledger: [],
        ranking_llm_calls: 0,
        provider_attempts: 0,
        unavailable_queries: [],
        expansion_policy: { mode: "research_context", service_area_model: "remote_first" },
        dropped_seeds: [],
      },
    })),
    CompetitiveEvidenceIncompleteError: class extends Error {
      code = "COMPETITIVE_EVIDENCE_INCOMPLETE";
    },
    CompetitiveDonorQualificationError: class extends Error {
      code = "COMPETITIVE_DONOR_QUALIFICATION_FAILED";
    },
    CompetitiveLandscapeInvalidError: class extends Error {
      code = "COMPETITIVE_LANDSCAPE_INVALID";
    },
  };
});
vi.mock("../../src/build-intelligence/store.js", () => ({
  persistIntelligenceArtifact: vi.fn(async () => ({ persisted: true, idempotent: false })),
  ArtifactDigestConflictError: class extends Error {
    code = "CONTENT_CONTRACT_HASH_MISMATCH";
  },
}));

import { RESEARCH_CONTEXT_SCHEMA } from "@quantum-l9/bot-interop";
import { registerBuildIntelligenceRoutes } from "../../src/api/build-intelligence.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";
import { createCompetitiveLandscape } from "../../src/build-intelligence/competitive-landscape.js";

const AUTH = { authorization: "Bearer machine-key" };

const baseBody = {
  client_id: "client-1",
  build_id: "build-1",
  market: { niche: "crm consulting", country: "United States", language: "English" },
  desired_donor_count: 3,
};

const researchContext = {
  schema: RESEARCH_CONTEXT_SCHEMA,
  offers: ["CRM Transformation", "AI RevOps"],
  audience: ["B2B SaaS companies"],
  business_facts: [{ key: "delivery", value: "remote engagements" }],
  routes: [
    { route_id: "home", purpose: "primary landing", label: "Home" },
    { route_id: "crm", purpose: "CRM transformation programmes", label: "CRM" },
  ],
  service_area_model: "remote_first",
};

let app: FastifyInstance;
beforeEach(async () => {
  _resetRateLimiter();
  vi.mocked(createCompetitiveLandscape).mockClear();
  app = Fastify({ logger: false });
  registerApiSecurity(app);
  await registerBuildIntelligenceRoutes(app);
  await app.ready();
});
afterEach(async () => {
  await app.close();
});

async function post(payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: "/api/build-intelligence/competitive-landscape",
    headers: AUTH,
    payload,
  });
}

describe("POST /api/build-intelligence/competitive-landscape — research_context (bot-interop 1.8.0)", () => {
  it("accepts research_context without seed_queries and forwards it to the producer", async () => {
    const res = await post({ ...baseBody, research_context: researchContext });
    expect(res.statusCode).toBe(201);
    const request = vi.mocked(createCompetitiveLandscape).mock.calls[0]?.[0];
    expect(request?.research_context).toEqual(researchContext);
    expect(request && "seed_queries" in request).toBe(false);
  });

  it("forwards caller seeds beside a research context", async () => {
    const seeds = [{ query: "salesforce migration partner", intent: "commercial" }];
    const res = await post({ ...baseBody, research_context: researchContext, seed_queries: seeds });
    expect(res.statusCode).toBe(201);
    expect(vi.mocked(createCompetitiveLandscape).mock.calls[0]?.[0]?.seed_queries).toEqual(seeds);
  });

  it("still requires seed_queries when research_context is absent", async () => {
    const res = await post(baseBody);
    expect(res.statusCode).toBe(400);
    expect(createCompetitiveLandscape).not.toHaveBeenCalled();
  });

  it("rejects an unknown service_area_model, a wrong schema, an offer count out of range and unknown keys", async () => {
    for (const bad of [
      { ...researchContext, service_area_model: "global" },
      { ...researchContext, schema: "l9.research-context/v2" },
      { ...researchContext, offers: Array.from({ length: 21 }, (_, i) => `offer ${i}`) },
      { ...researchContext, offers: [] },
      { ...researchContext, keywords: ["crm consultant near me"] },
    ]) {
      const res = await post({ ...baseBody, research_context: bad });
      expect(res.statusCode).toBe(400);
    }
    expect(createCompetitiveLandscape).not.toHaveBeenCalled();
  });
});
