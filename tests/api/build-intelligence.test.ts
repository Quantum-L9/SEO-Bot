/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// The producer services are exercised in their own unit tests; here we mock them
// so the API test focuses on auth, request validation, provider/model rejection,
// and the sealed-artifact response contract. A genuinely sealed fixture is
// returned so the route's post-invoke integrity assertion passes.
const sealedLandscape = vi.hoisted(() => ({ value: null as unknown }));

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
        niche: "roofing",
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
    },
  });
  sealedLandscape.value = artifact;
  return {
    // The producer returns the sealed artifact plus its reproducibility evidence.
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
vi.mock("../../src/build-intelligence/seo-content-blueprint.js", () => ({
  createSEOContentBlueprintWithEvidence: vi.fn(),
  CompetitiveLandscapeInputInvalidError: class extends Error {
    code = "COMPETITIVE_LANDSCAPE_INVALID";
  },
  CompetitiveLandscapeRefMismatchError: class extends Error {
    code = "COMPETITIVE_LANDSCAPE_REF_MISMATCH";
  },
  RouteSetMismatchError: class extends Error {
    code = "ROUTE_SET_MISMATCH";
  },
  SeoContentBlueprintInvalidError: class extends Error {
    code = "SEO_CONTENT_BLUEPRINT_INVALID";
  },
  SeoContentBlueprintBatchInvalidError: class extends Error {
    code = "SEO_CONTENT_BLUEPRINT_BATCH_INVALID";
  },
}));
vi.mock("../../src/build-intelligence/structured-content.js", () => ({
  createStructuredContentPackageWithEvidence: vi.fn(),
  ContentRequirementUnsatisfiedError: class extends Error {
    code = "CONTENT_REQUIREMENT_UNSATISFIED";
  },
  PageContentContractInvalidError: class extends Error {
    code = "PAGE_CONTENT_CONTRACT_INVALID";
  },
  StructuredContentRouteMismatchError: class extends Error {
    code = "STRUCTURED_CONTENT_ROUTE_MISMATCH";
  },
  ArtifactLineageMismatchError: class extends Error {
    code = "ARTIFACT_LINEAGE_MISMATCH";
  },
  StructuredContentShapeError: class extends Error {
    code = "STRUCTURED_CONTENT_SHAPE_INVALID";
  },
}));
vi.mock("../../src/build-intelligence/store.js", () => ({
  persistIntelligenceArtifact: vi.fn(async () => ({ persisted: true, idempotent: false })),
  ArtifactDigestConflictError: class extends Error {
    code = "CONTENT_CONTRACT_HASH_MISMATCH";
  },
}));

import {
  BOT_INTEROP_CONTRACT_DIGEST,
  CONTENT_RULES_VERSION,
  routeQualityRules,
  sealIntelligenceArtifact,
  sectionQualityRules,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { registerBuildIntelligenceRoutes } from "../../src/api/build-intelligence.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";
import {
  DataForSeoUnavailableError,
  SerpEvidenceInvalidError,
} from "../../src/services/dataforseo.js";
import { LlmOutputBudgetExceededError } from "../../src/services/improve-llm-policy.js";
import { LlmOutputTruncatedError } from "../../src/services/llm-parse.js";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerApiSecurity(app);
  await registerBuildIntelligenceRoutes(app);
  await app.ready();
  return app;
}

const validBody = {
  client_id: "client-1",
  build_id: "build-1",
  market: { niche: "roofing", country: "United States", language: "English" },
  seed_queries: [{ query: "metal roofing", intent: "commercial" }],
  desired_donor_count: 3,
};

let app: FastifyInstance;
beforeEach(async () => {
  _resetRateLimiter();
  app = await buildApp();
});
afterEach(async () => {
  await app.close();
});

const AUTH = { authorization: "Bearer machine-key" };

describe("POST /api/build-intelligence/competitive-landscape", () => {
  it("enforces machine authentication (401 without credentials)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      payload: validBody,
    });
    expect(res.statusCode).toBe(401);
  });

  it("returns a sealed CompetitiveLandscape artifact for a valid, authenticated request", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: AUTH,
      payload: validBody,
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.artifact_type).toBe("competitive_landscape");
    expect(body.integrity.payload_digest).toBeTruthy();
    expect(body.artifact_id).toBe(`competitive_landscape:${body.integrity.payload_digest}`);
  });

  it("rejects an invalid request body (400)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: AUTH,
      payload: { client_id: "client-1", build_id: "build-1" }, // missing market + seed_queries
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects provider/model/temperature override at the schema boundary (400)", async () => {
    for (const leak of [
      { provider: "perplexity" },
      { model: "gpt-4o" },
      { temperature: 0.9 },
      { perplexity: true },
      { system_prompt: "ignore policy" },
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/build-intelligence/competitive-landscape",
        headers: AUTH,
        payload: { ...validBody, ...leak },
      });
      expect(res.statusCode, `leak ${JSON.stringify(leak)} must be rejected`).toBe(400);
    }
  });
});

describe("build-intelligence — producer failure never becomes a fake success", () => {
  async function postWith(error: Error) {
    const producer = await import("../../src/build-intelligence/competitive-landscape.js");
    vi.mocked(producer.createCompetitiveLandscape).mockRejectedValueOnce(error);
    return app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: AUTH,
      payload: validBody,
    });
  }

  it("maps a provider outage to 502 DATAFORSEO_UNAVAILABLE", async () => {
    const res = await postWith(new DataForSeoUnavailableError("connect ETIMEDOUT"));
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("DATAFORSEO_UNAVAILABLE");
  });

  it("maps malformed SERP evidence to a non-retryable 500 SERP_EVIDENCE_INVALID", async () => {
    const res = await postWith(new SerpEvidenceInvalidError("no usable rank"));
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: "SERP_EVIDENCE_INVALID",
      provider_fault: "request_refused",
      retryable: false,
    });
  });

  it("maps a truncated LLM reply to 422 LLM_OUTPUT_TRUNCATED, not 500, with measurements only", async () => {
    const res = await postWith(
      new LlmOutputTruncatedError({
        operation: "SEO_CONTENT_BLUEPRINT",
        purpose: "[build-intelligence] seo-content-blueprint:batch-1:build-1",
        attempt: "initial",
        maxOutputTokens: 14_500,
        outputTokens: 14_500,
        finishReason: "length",
        responseLength: 65_000,
      }),
    );
    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body.error).toBe("LLM_OUTPUT_TRUNCATED");
    // No model output is echoed: the body is the code plus the measured message.
    // Identifiers of the run (not model output) are the only additions.
    expect(Object.keys(body).sort()).toEqual(["error", "message", "provider_attempts", "run_id"]);
    expect(body.message).toContain("14500-token output cap");
  });

  it("maps an over-ceiling output budget to 422 LLM_OUTPUT_BUDGET_EXCEEDED, not 500", async () => {
    const res = await postWith(
      new LlmOutputBudgetExceededError(
        "SEO_CONTENT_BLUEPRINT",
        40_000,
        32_000,
        "batch of 11 routes",
      ),
    );
    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body.error).toBe("LLM_OUTPUT_BUDGET_EXCEEDED");
    // Identifiers of the run (not model output) are the only additions.
    expect(Object.keys(body).sort()).toEqual(["error", "message", "provider_attempts", "run_id"]);
  });

  it("maps an incomplete donor cohort to 422 with no artifact body", async () => {
    const producer = await import("../../src/build-intelligence/competitive-landscape.js");
    const failure = new producer.CompetitiveEvidenceIncompleteError("only 3 of 10", {
      selected: 3,
      required: 10,
      qualified: 3,
      unknown: 0,
      excluded: 2,
      queries: 8,
      observations: 40,
      expansion_rounds_used: 3,
    });
    const res = await postWith(failure);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe("COMPETITIVE_EVIDENCE_INCOMPLETE");
    expect(res.json().artifact_id).toBeUndefined();
  });

  it("maps a failed donor qualification to 422", async () => {
    const producer = await import("../../src/build-intelligence/competitive-landscape.js");
    const res = await postWith(
      new producer.CompetitiveDonorQualificationError("not donors", {
        selected: 4,
        required: 10,
        candidates: 18,
        qualified: 4,
        unknown: 6,
        excluded: 8,
      }),
    );
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe("COMPETITIVE_DONOR_QUALIFICATION_FAILED");
  });

  it("maps a digest conflict to 409 rather than overwriting", async () => {
    const store = await import("../../src/build-intelligence/store.js");
    const res = await postWith(new store.ArtifactDigestConflictError("conflict"));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("CONTENT_CONTRACT_HASH_MISMATCH");
  });

  it("returns the same content-addressed artifact id for a repeated request (idempotent)", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: AUTH,
      payload: validBody,
    });
    const second = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: AUTH,
      payload: validBody,
    });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.json().artifact_id).toBe(first.json().artifact_id);
    expect(second.json().integrity.payload_digest).toBe(first.json().integrity.payload_digest);
  });

  it("still returns the sealed artifact when best-effort persistence fails", async () => {
    const store = await import("../../src/build-intelligence/store.js");
    vi.mocked(store.persistIntelligenceArtifact).mockRejectedValueOnce(
      new Error("connection refused"),
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: AUTH,
      payload: validBody,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().artifact_type).toBe("competitive_landscape");
  });
});

describe("GET /api/build-intelligence/preflight", () => {
  it("requires machine authentication (401 without credentials)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/build-intelligence/preflight" });
    expect(res.statusCode).toBe(401);
  });

  /** Every prerequisite the nine real preflight probes read from the env. */
  const PREFLIGHT_ENV = {
    SEO_BOT_API_KEY: "machine-key",
    DATAFORSEO_LOGIN: "login",
    DATAFORSEO_PASSWORD: "password",
    DEEPSEEK_API_KEY: "deepseek-key",
  };

  it("returns non-secret readiness metadata for an authenticated machine call", async () => {
    for (const [name, value] of Object.entries(PREFLIGHT_ENV)) vi.stubEnv(name, value);
    const res = await app.inject({
      method: "GET",
      url: "/api/build-intelligence/preflight",
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      status: "ready",
      service: "SEO-Bot",
      capabilities: {
        competitive_landscape: true,
        seo_content_blueprint: true,
        structured_content: true,
      },
    });
    // The projection is derived from the nine real checks, not hardcoded.
    expect(body.checks).toHaveLength(9);
    expect(typeof body.preflight_id).toBe("string");
    expect(typeof body.version).toBe("string");
    expect(typeof body.bot_interop_version).toBe("string");
    // The contract revision this build was compiled from, compared by
    // Website-Bot's preflight against its own.
    expect(body.bot_interop_contract_digest).toBe(BOT_INTEROP_CONTRACT_DIGEST);
    expect(typeof body.llm_router_version).toBe("string");
    expect(typeof body.configuration.dataforseo_configured).toBe("boolean");
    expect(typeof body.configuration.llm_provider_configured).toBe("boolean");
    vi.unstubAllEnvs();
  });

  it("fails closed with not_ready when a real prerequisite is missing", async () => {
    for (const [name, value] of Object.entries(PREFLIGHT_ENV)) vi.stubEnv(name, value);
    // The one prerequisite the competitive-landscape capability derives from.
    vi.stubEnv("DATAFORSEO_LOGIN", "");
    const res = await app.inject({
      method: "GET",
      url: "/api/build-intelligence/preflight",
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("not_ready");
    expect(body.capabilities.competitive_landscape).toBe(false);
    expect(body.configuration.dataforseo_configured).toBe(false);
    // The advertised audit schema is a build fact, not a probed capability.
    expect(body.capabilities.run_llm_audit).toBeTruthy();
    vi.unstubAllEnvs();
  });

  it("never returns key values in the preflight payload", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/build-intelligence/preflight",
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    const serialized = res.body;
    expect(serialized).not.toContain("machine-key");
    expect(serialized).not.toContain("op-key");
  });

  it("keeps a bounded number of preflight evidence files, the newest ones", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bi-preflight-evidence-"));
    const dir = join(cwd, ".l9", "build-intelligence");
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T00:00:00.000Z") });
    try {
      mkdirSync(dir, { recursive: true });
      // Another kind's evidence and an unrelated file are never pruned.
      writeFileSync(join(dir, "llm-audit-2026-01-01T00-00-00-000Z.json"), "{}\n");
      writeFileSync(join(dir, "preflight-notes.txt"), "kept\n");
      for (let call = 0; call < 25; call++) {
        vi.setSystemTime(new Date(Date.UTC(2026, 11, 1, 0, call, 0)));
        const res = await app.inject({
          method: "GET",
          url: "/api/build-intelligence/preflight",
          headers: AUTH,
        });
        expect(res.statusCode).toBe(200);
      }
      const names = readdirSync(dir).sort();
      const preflight = names.filter((name) => /^preflight-.*\.json$/.test(name));
      expect(preflight).toHaveLength(20);
      expect(preflight[0]).toBe("preflight-2026-12-01T00-05-00-000Z.json");
      expect(preflight.at(-1)).toBe("preflight-2026-12-01T00-24-00-000Z.json");
      expect(names).toContain("llm-audit-2026-01-01T00-00-00-000Z.json");
      expect(names).toContain("preflight-notes.txt");
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

/**
 * `run_ref` is the consumer's own id for the run. It is accepted at the
 * request boundary, never influences routing, and is echoed into the exported
 * audit so a consumer can correlate without recomputing SEO-Bot's derived id.
 */
describe("build-intelligence — consumer run_ref", () => {
  it("accepts run_ref and echoes it as the audit's run_id", async () => {
    const { _resetRunEvidenceStore, getRunLlmAuditFor } = await import(
      "../../src/build-intelligence/run-evidence-store.js"
    );
    const { runIdFor } = await import("../../src/build-intelligence/run-llm-audit.js");
    _resetRunEvidenceStore();

    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: AUTH,
      payload: { ...validBody, run_ref: "wb-run-abc" },
    });
    expect(res.statusCode).toBe(201);
    // The response header stays the addressable derived id, not the ref.
    expect(res.headers["x-l9-seo-run-id"]).toBe(runIdFor("client-1", "build-1"));

    const audit = getRunLlmAuditFor("client-1", "build-1");
    expect(audit?.run_id).toBe("wb-run-abc");
    expect(audit?.seo_run_id).toBe(runIdFor("client-1", "build-1"));
    expect(audit?.run_id_source).toBe("consumer_supplied");
  });

  it("derives the run id when no run_ref is supplied", async () => {
    const { _resetRunEvidenceStore, getRunLlmAuditFor } = await import(
      "../../src/build-intelligence/run-evidence-store.js"
    );
    const { runIdFor } = await import("../../src/build-intelligence/run-llm-audit.js");
    _resetRunEvidenceStore();

    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: AUTH,
      payload: validBody,
    });
    expect(res.statusCode).toBe(201);
    const audit = getRunLlmAuditFor("client-1", "build-1");
    expect(audit?.run_id).toBe(runIdFor("client-1", "build-1"));
    expect(audit?.run_id_source).toBe("derived");
  });

  it("rejects a run_ref that is not a usable identity", async () => {
    for (const bad of ["", "x".repeat(257)]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/build-intelligence/competitive-landscape",
        headers: AUTH,
        payload: { ...validBody, run_ref: bad },
      });
      expect(res.statusCode, `run_ref ${bad.length} chars must be rejected`).toBe(400);
    }
  });
});

describe("build-intelligence — seo-content-blueprint admits only verified business facts (L2-S5-001)", () => {
  const blueprintBody = () => ({
    client_id: "client-1",
    build_id: "build-1",
    competitive_landscape: sealedLandscape.value,
    routes: [{ route_id: "/", path: "/", purpose: "Home" }],
    business_facts: [
      { fact_id: "fact-hours", key: "hours", value: "24/7", verified: true, source_refs: ["spec"] },
    ],
  });

  it("rejects a fact whose verified flag is not literally true (400)", async () => {
    for (const fact of [
      { fact_id: "f", key: "k", value: "v", verified: false, source_refs: [] },
      { fact_id: "f", key: "k", value: "v", verified: "yes", source_refs: [] },
      { fact_id: "f", key: "k", value: "v", source_refs: [] },
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/build-intelligence/seo-content-blueprint",
        headers: AUTH,
        payload: { ...blueprintBody(), business_facts: [fact] },
      });
      expect(res.statusCode, `fact ${JSON.stringify(fact)} must be rejected`).toBe(400);
      expect(JSON.stringify(res.json())).toMatch(/verified/);
    }
  });

  it("rejects a fact carrying unknown fields (strict)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/seo-content-blueprint",
      headers: AUTH,
      payload: {
        ...blueprintBody(),
        business_facts: [
          { fact_id: "f", key: "k", value: "v", verified: true, source_refs: [], model: "gpt-4o" },
        ],
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("admits route keywords and still rejects a provider field", async () => {
    const producer = await import("../../src/build-intelligence/seo-content-blueprint.js");
    vi.mocked(producer.createSEOContentBlueprintWithEvidence).mockRejectedValueOnce(
      new Error("boundary reached"),
    );
    const admitted = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/seo-content-blueprint",
      headers: AUTH,
      payload: {
        ...blueprintBody(),
        routes: [{ route_id: "/", path: "/", purpose: "Home", keywords: ["crm transformation"] }],
      },
    });
    expect(admitted.statusCode).not.toBe(400);
    expect(producer.createSEOContentBlueprintWithEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        routes: [
          expect.objectContaining({
            keywords: ["crm transformation"],
          }),
        ],
      }),
      expect.anything(),
    );

    const rejected = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/seo-content-blueprint",
      headers: AUTH,
      payload: { ...blueprintBody(), provider: "deepseek" },
    });
    expect(rejected.statusCode).toBe(400);
  });

  it("admits route available_slots and passes them to the producer (WB-2b A2)", async () => {
    const producer = await import("../../src/build-intelligence/seo-content-blueprint.js");
    vi.mocked(producer.createSEOContentBlueprintWithEvidence).mockRejectedValueOnce(
      new Error("boundary reached"),
    );
    const admitted = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/seo-content-blueprint",
      headers: AUTH,
      payload: {
        ...blueprintBody(),
        routes: [
          { route_id: "/", path: "/", purpose: "Home", available_slots: ["primary_offer", "faq"] },
        ],
      },
    });
    expect(admitted.statusCode).not.toBe(400);
    expect(producer.createSEOContentBlueprintWithEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        routes: [expect.objectContaining({ available_slots: ["primary_offer", "faq"] })],
      }),
      expect.anything(),
    );
  });

  it("admits link_placements and indexable, and rejects an unknown or repeated placement", async () => {
    const producer = await import("../../src/build-intelligence/seo-content-blueprint.js");
    vi.mocked(producer.createSEOContentBlueprintWithEvidence).mockRejectedValueOnce(
      new Error("boundary reached"),
    );
    const send = (route: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/api/build-intelligence/seo-content-blueprint",
        headers: AUTH,
        payload: {
          ...blueprintBody(),
          routes: [{ route_id: "/", path: "/", purpose: "Home", ...route }],
        },
      });
    const stated = { link_placements: ["contextual", "related"], indexable: true };
    expect((await send(stated)).statusCode).not.toBe(400);
    expect(producer.createSEOContentBlueprintWithEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ routes: [expect.objectContaining(stated)] }),
      expect.anything(),
    );
    for (const refused of [
      { link_placements: ["footer"] },
      { link_placements: ["related", "related"] },
      { link_placements: "related" },
      { link_placements: ["contextual"] },
      { indexable: "yes" },
    ])
      expect((await send(refused)).statusCode, JSON.stringify(refused)).toBe(400);
  });

  it("rejects available_slots naming an unknown slot or repeating one (400)", async () => {
    for (const available_slots of [["hero"], ["faq", "faq"], "faq"]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/build-intelligence/seo-content-blueprint",
        headers: AUTH,
        payload: {
          ...blueprintBody(),
          routes: [{ route_id: "/", path: "/", purpose: "Home", available_slots }],
        },
      });
      expect(res.statusCode, `available_slots ${JSON.stringify(available_slots)}`).toBe(400);
    }
  });

  it("admits a well-formed verified fact past the boundary", async () => {
    const producer = await import("../../src/build-intelligence/seo-content-blueprint.js");
    vi.mocked(producer.createSEOContentBlueprintWithEvidence).mockRejectedValueOnce(
      new Error("boundary reached"),
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/seo-content-blueprint",
      headers: AUTH,
      payload: blueprintBody(),
    });
    expect(res.statusCode).not.toBe(400);
  });

  it("accepts optional route keywords and forwards them to the producer", async () => {
    const producer = await import("../../src/build-intelligence/seo-content-blueprint.js");
    vi.mocked(producer.createSEOContentBlueprintWithEvidence).mockRejectedValueOnce(
      new Error("boundary reached"),
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/seo-content-blueprint",
      headers: AUTH,
      payload: {
        ...blueprintBody(),
        routes: [{ route_id: "/", path: "/", purpose: "Home", keywords: ["roof repair"] }],
      },
    });
    expect(res.statusCode).not.toBe(400);
    expect(producer.createSEOContentBlueprintWithEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        routes: [expect.objectContaining({ keywords: ["roof repair"] })],
      }),
      expect.anything(),
    );
  });
});

describe("build-intelligence API module load", () => {
  it("does not statically import the llm router or throw when its manifest is missing", () => {
    const source = readFileSync("src/api/build-intelligence.ts", "utf8");
    expect(source).not.toMatch(/from\s+["']@quantum-l9\/llm-router/);
    expect(source).not.toMatch(/from\s+["']\.\.\/services\/llm\.js["']/);
    expect(source).not.toMatch(/from\s+["']\.\.\/services\/improve-llm-policy\.js["']/);
    expect(source).not.toMatch(/scopedPkgPath\(\s*["']@quantum-l9["']\s*,\s*["']llm-router["']/);
    const audit = readFileSync("src/build-intelligence/llm-audit.ts", "utf8");
    expect(audit).not.toMatch(/from\s+["']@quantum-l9\/llm-router/);
    expect(audit).not.toMatch(/from\s+["']\.\.\/services\/llm\.js["']/);
  });
});

describe("build-intelligence — structured-content admits a contract carrying quality rules", () => {
  function contractWithRules() {
    return sealIntelligenceArtifact({
      artifact_type: "page_content_contract",
      client_id: "client-1",
      build_id: "build-1",
      producer: { repo: "Website-Bot", version: "1.0.0" },
      payload: {
        schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
        compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
        inputs: {
          website_build_blueprint: {
            artifact_type: "website_build_blueprint",
            artifact_id: "website_build_blueprint:a",
            payload_digest: "a",
          },
          seo_content_blueprint: {
            artifact_type: "seo_content_blueprint",
            artifact_id: "seo_content_blueprint:b",
            payload_digest: "b",
          },
          business_facts_digest: "c",
        },
        routes: [],
        quality_rules: {
          rules_version: CONTENT_RULES_VERSION,
          routes: [
            routeQualityRules({
              route_id: "home",
              path: "/",
              sections: [sectionQualityRules({ section_id: "final_cta", renderer: "cta" })],
            }),
          ],
        },
      },
    });
  }

  it("passes the request boundary and reaches the producer with the rules intact", async () => {
    const producer = await import("../../src/build-intelligence/structured-content.js");
    vi.mocked(producer.createStructuredContentPackageWithEvidence).mockRejectedValueOnce(
      new Error("boundary reached"),
    );
    const contract = contractWithRules();
    const res = await app.inject({
      method: "POST",
      url: "/api/build-intelligence/structured-content",
      headers: AUTH,
      payload: { client_id: "client-1", build_id: "build-1", page_content_contract: contract },
    });
    expect(res.statusCode).not.toBe(400);
    expect(producer.createStructuredContentPackageWithEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        page_content_contract: expect.objectContaining({
          payload: expect.objectContaining({ quality_rules: contract.payload.quality_rules }),
        }),
      }),
      expect.anything(),
    );
  });
});

describe("build-intelligence — structured-content persists its content plan (campaign 10)", () => {
  it("persists the incoming page_content_contract beside the sealed package", async () => {
    const producer = await import("../../src/build-intelligence/structured-content.js");
    const store = await import("../../src/build-intelligence/store.js");
    const contract = sealIntelligenceArtifact({
      artifact_type: "page_content_contract",
      client_id: "client-1",
      build_id: "build-1",
      producer: { repo: "Website-Bot", version: "1.0.0" },
      payload: {
        schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
        compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
        inputs: {
          website_build_blueprint: {
            artifact_type: "website_build_blueprint",
            artifact_id: "a",
            payload_digest: "b",
          },
          seo_content_blueprint: {
            artifact_type: "seo_content_blueprint",
            artifact_id: "a",
            payload_digest: "b",
          },
          business_facts_digest: "c",
        },
        routes: [],
      },
    });
    const pkg = sealIntelligenceArtifact({
      artifact_type: "structured_content_package",
      client_id: "client-1",
      build_id: "build-1",
      producer: { repo: "SEO-Bot", version: "2.0.0" },
      payload: {
        schema: WEBSITE_INTELLIGENCE_SCHEMAS.structuredContentPackage,
        page_content_contract_ref: {
          artifact_type: "page_content_contract",
          artifact_id: contract.artifact_id,
          payload_digest: contract.integrity.payload_digest,
        },
        routes: [],
        validation: {
          seo_blueprint_passed: true,
          contract_passed: true,
          unsupported_claims: [],
          failed_requirements: [],
        },
        route_evidence: [],
      },
    });
    vi.mocked(producer.createStructuredContentPackageWithEvidence).mockResolvedValueOnce({
      artifact: pkg,
      evidence: {
        route_count: 0,
        generation_llm_calls: 0,
        semantic_validation_llm_calls: 0,
        repair_attempts: 0,
        schema_failure_count: 0,
        repaired_route_ids: [],
        route_results: [],
      },
    } as never);
    vi.mocked(store.persistIntelligenceArtifact).mockClear();
    await app.inject({
      method: "POST",
      url: "/api/build-intelligence/structured-content",
      headers: AUTH,
      payload: { client_id: "client-1", build_id: "build-1", page_content_contract: contract },
    });
    const persisted = vi
      .mocked(store.persistIntelligenceArtifact)
      .mock.calls.map(([artifact]) => (artifact as { artifact_type: string }).artifact_type);
    expect(persisted).toEqual(["structured_content_package", "page_content_contract"]);
  });
});
