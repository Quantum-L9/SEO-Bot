/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

/**
 * The registration route is rate-limited twice: by the app-wide limiter
 * (src/api/security.ts, the strict set in `isStrictRateLimited`), wired the way
 * src/api/index.ts wires it, and by its own @fastify/rate-limit route config
 * (REGISTER_RATE_LIMIT), which CodeQL's js/missing-rate-limiting recognizes.
 * Both are proven here. The database is a double. No network.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const returning = vi.fn(async () => [{ id: "client-uuid-1" }]);
  const onConflictDoUpdate = vi.fn(() => ({ returning }));
  const values = vi.fn(() => ({ onConflictDoUpdate }));
  const insert = vi.fn(() => ({ values }));
  const select = vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }));
  return { insert, select };
});

vi.mock("../../src/core/config.js", () => ({ getConfig: () => ({}) }));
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

import { REGISTER_RATE_LIMIT, registerClientRoutes } from "../../src/api/clients/register.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";
import { githubFetch, sealedHandoff } from "./fixtures/website-handoff.js";

const KEY = "registration-key";
const REPO = "Quantum-L9/limited-site";

const handoff = () =>
  sealedHandoff({
    clientId: "limited-site",
    domain: "https://www.limited.example/",
    name: "Limited",
    industry: "services",
    state: "TX",
    keyword: "limited services",
    repo: REPO,
    deploymentUrl: "https://www.limited.example",
  });

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  _resetRateLimiter();
  app = Fastify();
  registerApiSecurity(app);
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

const register = (ip: string) =>
  app.inject({
    method: "POST",
    url: "/api/clients/register",
    payload: handoff(),
    headers: { authorization: `Bearer ${KEY}` },
    remoteAddress: ip,
  });

describe("POST /api/clients/register is rate-limited per IP", () => {
  it("serves 10 registrations a minute, then refuses with 429 before the handler runs", async () => {
    for (let i = 1; i <= 10; i++) expect((await register("10.1.0.1")).statusCode).toBe(201);
    expect(db.insert).toHaveBeenCalledTimes(10);
    const limited = await register("10.1.0.1");
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    // The refused request never reached the handler: nothing more was written.
    expect(db.insert).toHaveBeenCalledTimes(10);
    // Another caller has its own budget.
    expect((await register("10.1.0.2")).statusCode).toBe(201);
  });

  it("limits unauthenticated floods too", async () => {
    const unauthenticated = () =>
      app.inject({
        method: "POST",
        url: "/api/clients/register",
        payload: handoff(),
        remoteAddress: "10.1.0.3",
      });
    for (let i = 1; i <= 10; i++) expect((await unauthenticated()).statusCode).toBe(401);
    expect((await unauthenticated()).statusCode).toBe(429);
  });
});

/**
 * The route's own limiter (@fastify/rate-limit, config.rateLimit on the route),
 * proven WITHOUT the app-wide hook: the route is mounted alone, so any 429 here
 * comes from the plugin, not from src/api/security.ts.
 */
describe("POST /api/clients/register carries its own @fastify/rate-limit limit", () => {
  let routeOnly: FastifyInstance;

  beforeEach(async () => {
    routeOnly = Fastify();
    await registerClientRoutes(routeOnly, {
      fetchImpl: githubFetch(REPO),
      env: {
        SEO_BOT_API_KEY: KEY,
        SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN",
        CLIENT_GITHUB_TOKEN: "token",
      } as NodeJS.ProcessEnv,
      enqueueJob: async () => {},
    });
    await routeOnly.ready();
  });

  afterEach(async () => {
    await routeOnly.close();
  });

  const registerAlone = (ip: string) =>
    routeOnly.inject({
      method: "POST",
      url: "/api/clients/register",
      payload: handoff(),
      headers: { authorization: `Bearer ${KEY}` },
      remoteAddress: ip,
    });

  it("declares 10 a minute on the route", () => {
    expect(REGISTER_RATE_LIMIT).toEqual({ max: 10, timeWindow: 60_000 });
  });

  it("registers and re-registers within the limit, then refuses the 11th with 429 before the handler", async () => {
    const first = await registerAlone("10.2.0.1");
    expect(first.statusCode).toBe(201);
    expect(first.headers["x-ratelimit-limit"]).toBe("10");
    expect(first.headers["x-ratelimit-remaining"]).toBe("9");
    // Repeat registration of the same handoff is an upsert and still succeeds.
    for (let i = 2; i <= 10; i++) expect((await registerAlone("10.2.0.1")).statusCode).toBe(201);
    expect(db.insert).toHaveBeenCalledTimes(10);

    const limited = await registerAlone("10.2.0.1");
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ statusCode: 429, error: "Too Many Requests" });
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(db.insert).toHaveBeenCalledTimes(10);

    // Another IP keeps its own budget.
    expect((await registerAlone("10.2.0.2")).statusCode).toBe(201);
  });

  it("counts unauthenticated attempts against the same budget", async () => {
    const unauthenticated = () =>
      routeOnly.inject({
        method: "POST",
        url: "/api/clients/register",
        payload: handoff(),
        remoteAddress: "10.2.0.3",
      });
    for (let i = 1; i <= 10; i++) expect((await unauthenticated()).statusCode).toBe(401);
    expect((await unauthenticated()).statusCode).toBe(429);
  });
});
