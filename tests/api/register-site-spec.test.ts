/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

/**
 * Campaign 10 D-7: a Website-Bot handoff that carries `discoverability_site_spec`
 * onboards the client into discoverability surveillance with no hand-written
 * config. Spec: docs/campaign-10/HANDOFF_SITE_SPEC_SB_SPEC.md. The database is a
 * double; the verifier runs against the recorded-fixture origin. No network.
 */

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const state = { existing: [] as Array<{ config: unknown }> };
  const returning = vi.fn(async () => [{ id: "client-uuid-1" }]);
  const onConflictDoUpdate = vi.fn(() => ({ returning }));
  const values = vi.fn((..._args: unknown[]) => ({ onConflictDoUpdate }));
  const insert = vi.fn(() => ({ values }));
  const limit = vi.fn(async () => state.existing);
  const where = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  return { state, insert, values, select };
});

vi.mock("../../src/core/database/index.js", () => ({
  getDb: () => ({ insert: db.insert, select: db.select }),
  schema: { clients: { domain: "clients.domain", id: "clients.id", config: "clients.config" } },
}));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/llm/index.js", () => ({
  getLlmPort: () => ({ initClient: vi.fn(async () => undefined) }),
}));

import { registerClientRoutes } from "../../src/api/clients/register.js";
import {
  capabilityGate,
  runDiscoverabilityVerification,
} from "../../src/modules/web-vitals/discoverability-job.js";
import {
  capabilityEnabled,
  siteSpecFromClient,
} from "../../src/modules/web-vitals/discoverability-site-spec.js";
import {
  contractPath,
  fakeFetch,
  goodSite,
  ORGANIZATION,
  ORIGIN,
  publicLookup,
  WEBSITE,
} from "../modules/discoverability/fake-site.js";
import {
  HANDOFF_COMMIT as commit,
  githubFetch,
  sealedHandoff,
} from "./fixtures/website-handoff.js";

const KEY = "super-secret-key";
const AUTH = { authorization: `Bearer ${KEY}` };

/** The v1 spec exactly as the handoff carries it. */
function handoffSpec(overrides: Record<string, unknown> = {}) {
  return {
    schema: "l9.discoverability-site-spec/v1",
    origin: ORIGIN,
    pages: [
      { path: "/", indexable: true },
      { path: "/about/", indexable: true },
    ],
    organization: ORGANIZATION,
    website: WEBSITE,
    blocked_crawlers: [],
    aliases: ["site.example"],
    ...overrides,
  };
}

const REPO = "Quantum-L9/site-example";

function handoff(spec?: unknown, emittedAt = "2026-12-05T12:00:00.000Z", unvalidated = false) {
  return sealedHandoff({
    clientId: "site-example",
    domain: "https://www.site.example/",
    name: "Site Example",
    industry: "consulting",
    state: "TX",
    keyword: "crm consulting",
    repo: REPO,
    deploymentUrl: "https://www.site.example",
    emittedAt,
    unvalidated,
    extra: spec !== undefined ? { discoverability_site_spec: spec } : {},
  });
}

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  db.state.existing = [];
  app = Fastify();
  await registerClientRoutes(app, {
    fetchImpl: githubFetch(REPO),
    env: {
      SEO_BOT_API_KEY: KEY,
      SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN",
      CLIENT_GITHUB_TOKEN: "token",
    } as NodeJS.ProcessEnv,
    enqueueJob: async () => {},
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

async function register(payload: object | string) {
  const res: LightMyRequestResponse = await app.inject({
    method: "POST",
    url: "/api/clients/register",
    payload,
    headers: AUTH,
  });
  return res;
}

/** The config the registration wrote. */
function storedConfig(): Record<string, unknown> {
  const values = db.values.mock.calls[0]?.[0] as { config: Record<string, unknown> };
  return values.config;
}

describe("handoff with discoverability_site_spec", () => {
  it("stores the spec, turns verify on, and leaves submission and the monitors off", async () => {
    const res = await register(handoff(handoffSpec()));
    expect(res.statusCode).toBe(201);
    const config = storedConfig();
    expect(config.discoverability_site_spec_status).toBe("provided");
    const block = config.discoverability as Record<string, unknown>;
    expect(block.site_spec).toMatchObject(handoffSpec());
    expect(block.capabilities).toEqual({ verify: true });
    expect(typeof block.site_spec_digest).toBe("string");
    for (const off of ["submit", "rank_monitor", "citation_monitor"] as const) {
      expect(capabilityEnabled(config, off)).toBe(false);
    }
  });

  it("the verifier job then runs for that client with no extra config", async () => {
    await register(handoff(handoffSpec()));
    const config = storedConfig();
    expect(capabilityGate({ clientId: "client-uuid-1", clientConfig: config }, "verify")).toBe(
      true,
    );
    expect(siteSpecFromClient(config).origin).toBe(ORIGIN);
    const outcome = await runDiscoverabilityVerification(config, contractPath, {
      fetchImpl: fakeFetch(goodSite()),
      lookup: publicLookup,
    });
    expect(outcome.status).toBe("verified");
    if (outcome.status === "verified") expect(outcome.report.status).toBe("pass");
  });

  it("refuses an invalid spec with a clear error and writes nothing", async () => {
    for (const bad of [
      handoffSpec({ origin: "https://www.site.example/path" }),
      handoffSpec({ pages: [] }),
      handoffSpec({ schema: "l9.discoverability-site-spec/v2" }),
      handoffSpec({ capabilities: { submit: true } }),
      "not an object",
    ]) {
      // Sealed as a sender that skipped bot-interop's own validation would.
      const res = await register(handoff(bad, undefined, true));
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        registered: false,
        error: "invalid discoverability_site_spec",
      });
      expect(String(res.json().detail).length).toBeGreaterThan(0);
    }
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe("handoff without a site spec", () => {
  it("keeps the legacy behaviour: verify stays off and the client is flagged", async () => {
    const res = await register(handoff());
    expect(res.statusCode).toBe(201);
    const config = storedConfig();
    expect(config.discoverability_site_spec_status).toBe("site_spec_unavailable");
    expect(config).not.toHaveProperty("discoverability");
    expect(capabilityEnabled(config, "verify")).toBe(false);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe("re-registration", () => {
  async function registeredBlock(spec: unknown, emittedAt?: string) {
    vi.clearAllMocks();
    const res = await register(handoff(spec, emittedAt));
    expect(res.statusCode).toBe(201);
    return storedConfig().discoverability as Record<string, unknown>;
  }

  it("a changed spec replaces the stored one deterministically and records the change", async () => {
    const first = await registeredBlock(handoffSpec());
    // The operator enabled submission between the two handoffs.
    db.state.existing = [
      { config: { discoverability: { ...first, capabilities: { verify: true, submit: true } } } },
    ];
    const changedSpec = handoffSpec({ pages: [{ path: "/", indexable: true }] });
    const second = await registeredBlock(changedSpec, "2026-12-06T09:00:00.000Z");
    expect(second.site_spec).toMatchObject(changedSpec);
    expect(second.capabilities).toEqual({ verify: true, submit: true });
    expect(second.site_spec_change).toEqual({
      previous_digest: first.site_spec_digest,
      digest: second.site_spec_digest,
      contract_id: `site-example:build:${commit}`,
      changed_at: "2026-12-06T09:00:00.000Z",
    });
    // The same spec again produces the same digest and records no new change.
    db.state.existing = [{ config: { discoverability: second } }];
    const third = await registeredBlock(changedSpec, "2026-12-07T09:00:00.000Z");
    expect(third.site_spec_digest).toBe(second.site_spec_digest);
    expect(third.site_spec_change).toEqual(second.site_spec_change);
  });

  it("keeps a legacy hand-written spec readable until a handoff spec replaces it", () => {
    const legacy = { discoverability: { ...handoffSpec(), capabilities: { verify: true } } };
    expect(siteSpecFromClient(legacy).origin).toBe(ORIGIN);
  });

  it("keeps the operator's Search Console property across a handoff spec", async () => {
    db.state.existing = [
      {
        config: {
          discoverability: {
            ...handoffSpec(),
            search_console_property: "sc-domain:site.example",
            capabilities: { verify: true, submit: true },
          },
        },
      },
    ];
    const res = await register(handoff(handoffSpec()));
    expect(res.statusCode).toBe(201);
    const spec = siteSpecFromClient(storedConfig());
    expect(spec.search_console_property).toBe("sc-domain:site.example");
    expect(spec.capabilities).toEqual({ verify: true, submit: true });
  });
});
