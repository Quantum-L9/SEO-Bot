import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { insertMock, valuesMock, onConflictDoUpdateMock, returningMock, initClientMock } =
  vi.hoisted(() => {
    const returningMock = vi.fn();
    const onConflictDoUpdateMock = vi.fn(() => ({ returning: returningMock }));
    const valuesMock = vi.fn((..._args: unknown[]) => ({
      onConflictDoUpdate: onConflictDoUpdateMock,
    }));
    const insertMock = vi.fn(() => ({ values: valuesMock }));
    const initClientMock = vi.fn();
    return { insertMock, valuesMock, onConflictDoUpdateMock, returningMock, initClientMock };
  });

vi.mock("../../src/core/database/index.js", () => ({
  // No stored row: every registration here is a first one.
  getDb: () => ({
    insert: insertMock,
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  }),
  schema: { clients: { domain: "clients.domain", id: "clients.id", config: "clients.config" } },
}));

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

vi.mock("../../src/llm/index.js", () => ({
  getLlmPort: () => ({ initClient: initClientMock }),
}));

import { registerClientRoutes } from "../../src/api/clients/register.js";
import {
  githubFetch,
  sealedHandoff,
  WEBSITE_BOT_DEFAULT_CREDENTIAL_REF,
} from "./fixtures/website-handoff.js";

const KEY = "super-secret-key";
const AUTH = { authorization: `Bearer ${KEY}` };

function v3Payload(githubCredentialRef?: string) {
  return sealedHandoff({
    githubCredentialRef,
    clientId: "example-co",
    domain: "https://www.Example.com/",
    name: "Example Co",
    industry: "roofing",
    state: "TX",
    keyword: "roof repair",
    repo: "Quantum-L9/example-site",
    deploymentUrl: "https://example.com",
  });
}

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  returningMock.mockResolvedValue([{ id: "client-uuid-1" }]);
  initClientMock.mockResolvedValue(undefined);
  process.env.SEO_BOT_API_KEY = KEY;
  process.env.CLIENT_GITHUB_TOKEN = "token";
  app = Fastify();
  await registerClientRoutes(app, {
    fetchImpl: githubFetch("Quantum-L9/example-site"),
    env: {
      SEO_BOT_API_KEY: KEY,
      SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN,CLIENT_VERCEL_HOOK",
      CLIENT_GITHUB_TOKEN: "token",
    } as NodeJS.ProcessEnv,
    enqueueJob: async () => {},
  });
  await app.ready();
});

afterEach(async () => {
  delete process.env.SEO_BOT_API_KEY;
  delete process.env.CLIENT_GITHUB_TOKEN;
  await app?.close();
});

describe("POST /api/clients/register", () => {
  it("registers a valid v3 handoff, normalizes the domain, and returns 201", async () => {
    const payload = v3Payload();
    const res = await app.inject({
      method: "POST",
      url: "/api/clients/register",
      payload,
      headers: { ...AUTH, "idempotency-key": payload.contract_id },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ registered: true, client_id: "example-co" });
    expect(insertMock).toHaveBeenCalledOnce();
    expect(initClientMock).toHaveBeenCalledWith("client-uuid-1");

    const inserted = valuesMock.mock.calls[0][0] as {
      domain: string;
      config: { targetKeywords: unknown };
    };
    expect(inserted.domain).toBe("example.com");
    expect(inserted.config.targetKeywords).toEqual([{ keyword: "roof repair", priority: "high" }]);
    expect(onConflictDoUpdateMock).toHaveBeenCalledOnce();
  });

  it("rejects a non-v3 payload with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/clients/register",
      payload: { schema_version: "2.0", domain: "example.com", name: "Example Co" },
      headers: AUTH,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().registered).toBe(false);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("returns 409 when idempotency-key does not match contract_id", async () => {
    const payload = v3Payload();
    const res = await app.inject({
      method: "POST",
      url: "/api/clients/register",
      payload,
      headers: { ...AUTH, "idempotency-key": "mismatched-key" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ registered: false, error: "idempotency_key_contract_mismatch" });
    expect(insertMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/clients/register — API key gate (fail closed)", () => {
  it("rejects missing bearer with 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/clients/register",
      payload: v3Payload(),
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects wrong bearer with 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/clients/register",
      payload: v3Payload(),
      headers: { authorization: "Bearer wrong" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("accepts a correct bearer token", async () => {
    const payload = v3Payload();
    const res = await app.inject({
      method: "POST",
      url: "/api/clients/register",
      payload,
      headers: { ...AUTH, "idempotency-key": payload.contract_id },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ registered: true, client_id: "example-co" });
  });
});

describe("POST /api/clients/register — unset machine key", () => {
  it("fails closed with 401, as the build-intelligence surface does, and writes nothing", async () => {
    const locked = Fastify();
    await registerClientRoutes(locked, {
      fetchImpl: githubFetch("Quantum-L9/example-site"),
      env: {} as NodeJS.ProcessEnv,
      enqueueJob: async () => {},
    });
    await locked.ready();
    try {
      const res = await locked.inject({
        method: "POST",
        url: "/api/clients/register",
        payload: v3Payload(),
        headers: AUTH,
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ registered: false, error: "authentication not configured" });
      expect(insertMock).not.toHaveBeenCalled();
    } finally {
      await locked.close();
    }
  });
});

describe("POST /api/clients/register — Website-Bot's default credential reference", () => {
  async function registerWithEnv(env: Record<string, string>) {
    const server = Fastify();
    await registerClientRoutes(server, {
      fetchImpl: githubFetch("Quantum-L9/example-site"),
      env: { SEO_BOT_API_KEY: KEY, ...env } as NodeJS.ProcessEnv,
      enqueueJob: async () => {},
    });
    await server.ready();
    try {
      return await server.inject({
        method: "POST",
        url: "/api/clients/register",
        payload: v3Payload(WEBSITE_BOT_DEFAULT_CREDENTIAL_REF),
        headers: AUTH,
      });
    } finally {
      await server.close();
    }
  }

  it("resolves env://SEO_BOT_SITE_GITHUB_TOKEN once the operator lists it", async () => {
    const res = await registerWithEnv({
      SITE_CREDENTIAL_ENV_NAMES: "SEO_BOT_SITE_GITHUB_TOKEN",
      SEO_BOT_SITE_GITHUB_TOKEN: "site-token",
    });
    expect(res.statusCode).toBe(201);
    const probes = res.json().probes as Array<{ name: string; ok: boolean; detail?: string }>;
    expect(probes[0]).toEqual({
      name: "credential",
      ok: true,
      detail: WEBSITE_BOT_DEFAULT_CREDENTIAL_REF,
    });
  });

  it("registers the client but answers 202 while the operator has not listed it (ADR-0009)", async () => {
    const res = await registerWithEnv({ SEO_BOT_SITE_GITHUB_TOKEN: "site-token" });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({
      registered: true,
      maintenance_ready: false,
      error: "SECRET_UNRESOLVED",
    });
    expect(String(res.json().probes[0].detail)).toContain("not an allowed site credential");
  });

  it("reports the reference unresolved, not disallowed, when it is listed but unset", async () => {
    const res = await registerWithEnv({ SITE_CREDENTIAL_ENV_NAMES: "SEO_BOT_SITE_GITHUB_TOKEN" });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ maintenance_ready: false, error: "SECRET_UNRESOLVED" });
    expect(String(res.json().probes[0].detail)).toContain("is unresolved");
  });
});
