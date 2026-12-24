/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

/**
 * A handoff's `geography` and its keywords' pages (bot-interop 1.11.0) reach the
 * stored client. The database is a double. No network.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const returning = vi.fn(async () => [{ id: "client-uuid-1" }]);
  const onConflictDoUpdate = vi.fn((_conflict: unknown) => ({ returning }));
  const values = vi.fn((_values: unknown) => ({ onConflictDoUpdate }));
  const limit = vi.fn(async () => []);
  return {
    values,
    onConflictDoUpdate,
    insert: vi.fn(() => ({ values })),
    select: vi.fn(() => ({ from: () => ({ where: () => ({ limit }) }) })),
    update: vi.fn(() => ({ set: () => ({ where: async () => {} }) })),
  };
});

vi.mock("../../src/core/database/index.js", () => ({
  getDb: () => ({ insert: db.insert, select: db.select, update: db.update }),
  schema: { clients: { domain: "clients.domain", id: "clients.id", config: "clients.config" } },
}));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/llm/index.js", () => ({
  getLlmPort: () => ({ initClient: vi.fn(async () => undefined) }),
}));

import { registerClientRoutes } from "../../src/api/clients/register.js";
import { githubFetch, sealedHandoff } from "./fixtures/website-handoff.js";

const KEY = "super-secret-key";
const REPO = "Quantum-L9/site-example";

const GEOGRAPHY = {
  schema: "l9.client-geography/v1",
  service_area_model: "state_based",
  countries: ["US"],
  primary_state: "TN",
  states_served: ["TN", "KY", "VA", "NC", "GA", "AL", "MS", "AR", "MO"],
  service_areas: [],
  physical_locations: [],
  source_refs: ["domain_spec:geography.states"],
};

function handoff(extra: Record<string, unknown> = {}, unvalidated = false) {
  return sealedHandoff({
    clientId: "site-example",
    domain: "www.site.example",
    name: "Site Example",
    industry: "insurance",
    state: "TN",
    keyword: "supplemental insurance",
    repo: REPO,
    deploymentUrl: "https://www.site.example",
    unvalidated,
    extra,
  });
}

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  app = Fastify();
  await registerClientRoutes(app, {
    fetchImpl: githubFetch(REPO),
    env: {
      SEO_BOT_API_KEY: KEY,
      SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN",
      CLIENT_GITHUB_TOKEN: "token",
    } as NodeJS.ProcessEnv,
    enqueueJob: vi.fn(async () => {}),
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const register = (payload: object) =>
  app.inject({
    method: "POST",
    url: "/api/clients/register",
    payload,
    headers: { authorization: `Bearer ${KEY}` },
  });

const stored = () =>
  db.values.mock.calls[0]?.[0] as { country?: string; config: Record<string, unknown> };

describe("handoff with geography", () => {
  it("stores every declared state, the model and the country, and invents no office", async () => {
    const res = await register(handoff({ geography: GEOGRAPHY }));
    expect(res.statusCode).toBe(201);
    expect(stored().config.geography).toEqual(GEOGRAPHY);
    expect(stored().country).toBe("US");
  });

  it("stores the page the specification wrote a keyword for", async () => {
    const target_keywords = [
      { keyword: "supplemental insurance", priority: "high", target_page: "/service-area" },
      { keyword: "accident insurance", priority: "medium" },
    ];
    await register(handoff({ seo: { target_keywords, competitor_urls: [] } }));
    expect(stored().config.targetKeywords).toEqual([
      { keyword: "supplemental insurance", priority: "high", targetPage: "/service-area" },
      { keyword: "accident insurance", priority: "medium" },
    ]);
  });

  it("accepts an older handoff without it, and writes neither geography nor country", async () => {
    const res = await register(handoff());
    expect(res.statusCode).toBe(201);
    expect(stored().config).not.toHaveProperty("geography");
    expect(stored()).not.toHaveProperty("country");
  });

  it("does not choose a country when several are declared", async () => {
    await register(handoff({ geography: { ...GEOGRAPHY, countries: ["US", "CA"] } }));
    expect(stored()).not.toHaveProperty("country");
  });

  it("refuses a geography whose primary state it does not serve", async () => {
    const res = await register(handoff({ geography: { ...GEOGRAPHY, primary_state: "TX" } }, true));
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(db.values).not.toHaveBeenCalled();
  });
});
