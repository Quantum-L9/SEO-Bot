/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

/**
 * The build-intelligence API admits a per-build ceiling and returns the
 * build's spend summary (campaign 10 build economics). Producers are doubles;
 * no provider is called.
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
    DATAFORSEO_LOGIN: "login",
    DATAFORSEO_PASSWORD: "pass",
    DATAFORSEO_TIMEOUT_MS: 90_000,
    DEFAULT_CLIENT_MONTHLY_BUDGET: 200,
    DEFAULT_CLIENT_WEEKLY_CEILING: 100,
    GLOBAL_MONTHLY_HARD_CEILING: 2000,
    DAILY_SPEND_CAP: undefined,
  }),
}));

const producer = vi.hoisted(() => ({ deps: [] as unknown[] }));
vi.mock("../../src/build-intelligence/competitive-landscape.js", async () => {
  const actual =
    await vi.importActual<typeof import("@quantum-l9/bot-interop")>("@quantum-l9/bot-interop");
  const artifact = actual.sealIntelligenceArtifact({
    artifact_type: "competitive_landscape",
    client_id: "client-econ",
    build_id: "build-econ",
    producer: { repo: "SEO-Bot", version: "2.1.0" },
    payload: {
      schema: actual.WEBSITE_INTELLIGENCE_SCHEMAS.competitiveLandscape,
      market: { niche: "crm", country: "United States", language: "English", device: "desktop" },
      query_portfolio: [],
      observations: [],
      domains: [],
      selected_donors: [{ domain: "a.example", aggregate_visibility: 1, observation_ids: ["o1"] }],
      exclusions: [],
      evidence_complete: true,
      ranking_llm_calls: 0,
    },
  });
  return {
    createCompetitiveLandscape: vi.fn(async (_request: unknown, deps: unknown) => {
      producer.deps.push(deps);
      return { artifact, evidence: { ranking_llm_calls: 0 } };
    }),
    CompetitiveEvidenceIncompleteError: class extends Error {},
    CompetitiveDonorQualificationError: class extends Error {},
    CompetitiveLandscapeInvalidError: class extends Error {},
  };
});
vi.mock("../../src/build-intelligence/store.js", () => ({
  persistIntelligenceArtifact: vi.fn(async () => ({ persisted: true, idempotent: false })),
  ArtifactDigestConflictError: class extends Error {},
}));

import { registerBuildIntelligenceRoutes } from "../../src/api/build-intelligence.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";
import {
  BUILD_CEILING_HEADER,
  BUILD_SPEND_HEADER,
} from "../../src/build-intelligence/build-spend-admission.js";
import { clearSpendLedger } from "../../src/build-intelligence/spend-ledger.js";
import { DataForSeoClient } from "../../src/services/dataforseo.js";

const AUTH = { authorization: "Bearer machine-key" };
const body = {
  client_id: "client-econ",
  build_id: "build-econ",
  market: { niche: "crm", country: "United States", language: "English" },
  seed_queries: [{ query: "crm consulting", intent: "commercial" }],
  desired_donor_count: 1,
};

let app: FastifyInstance;
beforeEach(async () => {
  _resetRateLimiter();
  clearSpendLedger();
  producer.deps.length = 0;
  app = Fastify({ logger: false });
  registerApiSecurity(app);
  await registerBuildIntelligenceRoutes(app);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  clearSpendLedger();
});

describe("build-intelligence API: per-build ceiling and spend summary", () => {
  it("admits the ceiling, hands the producer a spend-gated DataForSEO client and returns the summary", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: { ...AUTH, [BUILD_CEILING_HEADER]: "2.50" },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    expect((producer.deps[0] as { dataForSeo?: unknown }).dataForSeo).toBeInstanceOf(
      DataForSeoClient,
    );
    expect(JSON.parse(String(res.headers[BUILD_SPEND_HEADER]))).toMatchObject({
      client_id: "client-econ",
      build_id: "build-econ",
      ceiling_usd: 2.5,
      calls: 0,
    });
  });

  it("refuses a malformed ceiling before the producer runs", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: { ...AUTH, [BUILD_CEILING_HEADER]: "lots" },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
    expect(producer.deps).toEqual([]);
  });

  it("preflight advertises the ceiling header, the summary and the price table", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/build-intelligence/preflight",
      headers: { ...AUTH, [BUILD_CEILING_HEADER]: "3" },
    });
    expect(res.json().capabilities.build_spend).toMatchObject({
      ceiling_header: BUILD_CEILING_HEADER,
      summary_header: BUILD_SPEND_HEADER,
      summary_path: "/api/build-intelligence/build-spend",
      price_table: "dataforseo-pricing-2026-12-04",
      build_ceiling_usd: 3,
    });
    const bad = await app.inject({
      method: "GET",
      url: "/api/build-intelligence/preflight",
      headers: { ...AUTH, [BUILD_CEILING_HEADER]: "0" },
    });
    expect(bad.statusCode).toBe(400);
  });
});
