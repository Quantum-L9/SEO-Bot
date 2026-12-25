/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

/**
 * Boot order and the fail-closed secrets plane (Campaign 8, SB-3a, RC6/RC7).
 *
 * The vault is a stub: `@quantum-l9/infisical-config` is mocked to inject a
 * fixed set of values, exactly as a successful Universal Auth fetch would. No
 * live Infisical, database, Redis or provider is reached. The database,
 * scheduler and HTTP listen are stubbed at their module boundary.
 */

import { existsSync } from "node:fs";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withProps } from "../support/with-props.js";

// The first test imports the whole of src/index.ts cold, which can pass Vitest's
// default 5 s on a busy machine. Every assertion is unchanged.
vi.setConfig({ testTimeout: 30_000 });

const vault = vi.hoisted(() => ({
  values: {} as Record<string, string>,
  reachable: true,
  calls: [] as Array<Record<string, unknown>>,
}));

vi.mock("@quantum-l9/infisical-config", () => ({
  loadSecrets: vi.fn(async (options: Record<string, unknown>) => {
    vault.calls.push(options);
    if (!vault.reachable) throw new Error("connect ECONNREFUSED vault");
    let injected = 0;
    for (const [key, value] of Object.entries(vault.values)) {
      if (process.env[key] === undefined || process.env[key] === "") {
        process.env[key] = value;
        injected++;
      }
    }
    return { loaded: true, injected, source: "infisical" };
  }),
}));

vi.mock("../../src/core/logger.js", () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() };
  return {
    LOG_LEVELS: ["trace", "debug", "info", "warn", "error", "fatal"],
    getLogger: () => log,
    createModuleLogger: () => log,
    applyLogLevelFromEnv: vi.fn(() => "info"),
  };
});

const listen = vi.hoisted(() => vi.fn(async (_port: number) => undefined));
vi.mock("../../src/api/index.js", () => ({ startApiServer: listen }));

vi.mock("../../src/core/database/index.js", () => ({
  getDb: () => ({
    select: () => ({ from: () => ({ where: async () => [] }) }),
  }),
  closeDb: vi.fn(async () => undefined),
  schema: { clients: { id: "id", active: "active" } },
}));

vi.mock("../../src/core/scheduler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/scheduler.js")>()),
  // Every registration and lifecycle method is a no-op; no Redis is reached.
  getScheduler: () => new Proxy({}, { get: () => vi.fn(async () => undefined) }),
}));

// A sealed landscape, so the build-intelligence route's integrity check passes.
const sealed = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("../../src/build-intelligence/competitive-landscape.js", async () => {
  const interop =
    await vi.importActual<typeof import("@quantum-l9/bot-interop")>("@quantum-l9/bot-interop");
  const artifact = interop.sealIntelligenceArtifact({
    artifact_type: "competitive_landscape",
    client_id: "client-1",
    build_id: "build-1",
    producer: { repo: "SEO-Bot", version: "2.1.0" },
    payload: {
      schema: interop.WEBSITE_INTELLIGENCE_SCHEMAS.competitiveLandscape,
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
  sealed.value = artifact;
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
      },
    })),
    CompetitiveEvidenceIncompleteError: class extends Error {},
    CompetitiveDonorQualificationError: class extends Error {},
    CompetitiveLandscapeInvalidError: class extends Error {},
  };
});
vi.mock("../../src/build-intelligence/store.js", () => ({
  persistIntelligenceArtifact: vi.fn(async () => ({ persisted: true, idempotent: false })),
  ArtifactDigestConflictError: class extends Error {},
}));

/** Everything the server needs, held in the stub vault, not the environment. */
const VAULT_VALUES: Record<string, string> = {
  DATABASE_URL: "postgres://bot@127.0.0.1:5432/seo",
  REDIS_URL: "redis://127.0.0.1:6379",
  POSTHOG_API_URL: "https://posthog.invalid",
  POSTHOG_PERSONAL_API_KEY: "vault-posthog",
  DATAFORSEO_LOGIN: "vault-login",
  DATAFORSEO_PASSWORD: "vault-password",
  PAGESPEED_API_KEY: "vault-psi",
  L9_MEMORY_URL: "http://127.0.0.1:8100",
  L9_MEMORY_TOKEN: "vault-memory",
  SEO_BOT_API_KEY: "vault-machine-key",
  BOT_PORT: "3917",
};

const BOOTSTRAP_ONLY: Record<string, string> = {
  INFISICAL_CLIENT_ID: "client-id",
  INFISICAL_CLIENT_SECRET: "client-secret",
  INFISICAL_PROJECT_ID: "project-id",
  NODE_ENV: "test",
};

const originalEnv = process.env;
const originalCwd = process.cwd();

beforeEach(() => {
  vi.resetModules();
  listen.mockClear();
  vault.values = { ...VAULT_VALUES };
  vault.reachable = true;
  vault.calls = [];
  // Only the machine identity: no router keys, no DeepSeek key, nothing else.
  process.env = { ...BOOTSTRAP_ONLY } as NodeJS.ProcessEnv;
  // No stray .env in the working directory may supply a value.
  expect(existsSync(".env")).toBe(false);
});

afterEach(() => {
  process.env = originalEnv;
  process.chdir(originalCwd);
});

describe("server boot with only the Infisical bootstrap", () => {
  it("hydrates from the vault before validating config, then reaches listen", async () => {
    const { main } = await import("../../src/index.js");
    await main();

    expect(vault.calls).toHaveLength(1);
    expect(vault.calls[0]).toEqual(expect.objectContaining({ required: true, overwrite: false }));
    expect(listen).toHaveBeenCalledTimes(1);
    expect(listen).toHaveBeenCalledWith(3917);
    // The router and Perplexity keys are optional at boot.
    expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
    expect(process.env.PERPLEXITY_API_KEY).toBeUndefined();
  });

  it("fails closed with the typed Infisical error when the vault is unreachable", async () => {
    vault.reachable = false;
    const { main } = await import("../../src/index.js");
    const error = await main().catch((caught: unknown) => caught);

    expect(error).toMatchObject({ name: "InfisicalBootError", code: "INFISICAL_BOOT_FAILED" });
    expect((error as Error).message).toMatch(/Infisical/);
    expect(listen).not.toHaveBeenCalled();
  });

  it("reports a fatal startup error by classification, never by message", async () => {
    const { describeStartupError } = await import("../../src/index.js");
    const { InfisicalBootError } = await import("../../src/core/secrets.js");
    expect(describeStartupError(new InfisicalBootError("load_failed", "detail"))).toBe(
      "InfisicalBootError INFISICAL_BOOT_FAILED load_failed",
    );
    // Built at runtime so no credential-shaped literal is committed.
    const secret = ["vault", "value", "from", "env"].join("-");
    const leaky = withProps(new Error(`connect failed: ${secret}`), { code: secret });
    leaky.name = secret;
    expect(describeStartupError(leaky)).toBe("unexpected startup error");
  });

  it("fails at boot on a missing DEEPSEEK_PROVIDER_CONFIG_PATH, before listen", async () => {
    vault.values.DEEPSEEK_PROVIDER_CONFIG_PATH = "/nonexistent/deepseek-provider.json";
    const { main, describeStartupError } = await import("../../src/index.js");
    const error = await main().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "DeepSeekProviderConfigError", reason: "missing_file" });
    expect(describeStartupError(error)).toBe(
      "DeepSeekProviderConfigError DEEPSEEK_PROVIDER_CONFIG_INVALID missing_file",
    );
    expect(listen).not.toHaveBeenCalled();
  });

  it("refuses to read configuration before hydration while the bootstrap is set", async () => {
    const { loadConfig, ConfigBeforeHydrationError } = await import("../../src/core/config.js");
    expect(() => loadConfig()).toThrow(ConfigBeforeHydrationError);
  });

  it("accepts a build-intelligence request with the router and Perplexity keys absent", async () => {
    const { main } = await import("../../src/index.js");
    await main();

    const { registerApiSecurity, _resetRateLimiter } = await import("../../src/api/security.js");
    const { registerBuildIntelligenceRoutes } = await import("../../src/api/build-intelligence.js");
    _resetRateLimiter();
    const app = Fastify({ logger: false });
    registerApiSecurity(app);
    await registerBuildIntelligenceRoutes(app);
    await app.ready();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/build-intelligence/competitive-landscape",
        headers: { authorization: "Bearer vault-machine-key" },
        payload: {
          client_id: "client-1",
          build_id: "build-1",
          market: { niche: "roofing", country: "United States", language: "English" },
          seed_queries: [{ query: "metal roofing", intent: "commercial" }],
          desired_donor_count: 3,
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().artifact_id).toBe((sealed.value as { artifact_id: string }).artifact_id);
    } finally {
      await app.close();
    }
  });
});

describe("router keys resolve at the point of use", () => {
  it("names the absent key when a module that needs it is called", async () => {
    const { requireConfigKey, MissingConfigKeyError } = await import(
      "../../src/core/config-keys.js"
    );
    const call = () => requireConfigKey({}, "OPENROUTER_API_KEY", "the LLM router");
    expect(call).toThrow(MissingConfigKeyError);
    expect(call).toThrow(/OPENROUTER_API_KEY is required by the LLM router/);
    expect(requireConfigKey({ PERPLEXITY_API_KEY: "px" }, "PERPLEXITY_API_KEY", "x")).toBe("px");
  });
});
