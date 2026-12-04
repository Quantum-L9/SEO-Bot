/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

/**
 * research_context on POST /api/build-intelligence/competitive-landscape
 * (bot-interop 1.8.0, campaign 10 F-003): request validation, and what the
 * real producer searches for a validated request.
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

// The real producer runs; only the DataForSEO client is replaced by a recorded
// SERP shape (three operating companies per keyword), so no provider is called.
const searched = vi.hoisted(() => ({ keywords: [] as string[] }));
vi.mock("../../src/services/dataforseo.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/services/dataforseo.js")>(
    "../../src/services/dataforseo.js",
  );
  class RecordedSerpClient {
    providerAttempts = 0;
    async getOrganicSerp(params: { keyword: string }) {
      searched.keywords.push(params.keyword);
      return {
        keyword: params.keyword,
        locationName: "United States",
        languageName: "English",
        device: "desktop",
        observedAt: "2026-11-20T14:05:00.000Z",
        serpFeatures: [],
        questions: [],
        items: ["co-01.com", "co-02.com", "co-03.com"].map((domain, i) => ({
          rankAbsolute: i + 1,
          rankGroup: i + 1,
          url: `https://${domain}/`,
          domain,
          title: "",
          snippet: "",
        })),
      };
    }
  }
  return { ...actual, DataForSeoClient: RecordedSerpClient };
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
import { resetFailedSerpFingerprints } from "../../src/build-intelligence/competitive-landscape.js";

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
  searched.keywords = [];
  resetFailedSerpFingerprints();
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
  it("accepts research_context without seed_queries and researches the client's offers", async () => {
    const res = await post({ ...baseBody, research_context: researchContext });
    expect(res.statusCode).toBe(201);
    expect(searched.keywords).toEqual([
      "crm transformation",
      "ai revops",
      "crm transformation for b2b saas companies",
      "ai revops for b2b saas companies",
    ]);
    expect(res.json().payload.question_evidence).toEqual({ status: "none_observed", items: [] });
  });

  it("forwards caller seeds beside a research context", async () => {
    const seeds = [{ query: "salesforce migration partner", intent: "commercial" }];
    const res = await post({ ...baseBody, research_context: researchContext, seed_queries: seeds });
    expect(res.statusCode).toBe(201);
    expect(searched.keywords).toContain("salesforce migration partner");
  });

  it("still requires seed_queries when research_context is absent", async () => {
    const res = await post(baseBody);
    expect(res.statusCode).toBe(400);
    expect(searched.keywords).toEqual([]);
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
    expect(searched.keywords).toEqual([]);
  });
});
