import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { insertMock, valuesMock, returningMock, initClientMock } = vi.hoisted(() => {
  const returningMock = vi.fn();
  const onConflictDoUpdateMock = vi.fn(() => ({ returning: returningMock }));
  const valuesMock = vi.fn((..._args: unknown[]) => ({
    onConflictDoUpdate: onConflictDoUpdateMock,
  }));
  const insertMock = vi.fn(() => ({ values: valuesMock }));
  const initClientMock = vi.fn();
  return { insertMock, valuesMock, returningMock, initClientMock };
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
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/llm/index.js", () => ({
  getLlmPort: () => ({ initClient: initClientMock }),
}));

import { registerClientRoutes } from "../../src/api/clients/register.js";
import {
  HANDOFF_COMMIT as commit,
  githubFetch as repoFetch,
  sealedHandoff,
} from "./fixtures/website-handoff.js";

const KEY = "registration-key";
const AUTH = { authorization: `Bearer ${KEY}` };

function canonicalPayload() {
  return sealedHandoff({
    clientId: "canonical-client",
    domain: "https://www.Client.example.com/",
    name: "Client",
    industry: "services",
    state: "NC",
    keyword: "service nc",
    repo: "Quantum-L9/client-site",
    deploymentUrl: "https://client.example.com",
  });
}

const githubFetch = (options: { repoStatus?: number } = {}) =>
  repoFetch("Quantum-L9/client-site", options);

let app: FastifyInstance;
async function build(fetchImpl: typeof fetch) {
  app = Fastify();
  await registerClientRoutes(app, {
    fetchImpl,
    env: {
      SEO_BOT_API_KEY: KEY,
      SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN,CLIENT_VERCEL_HOOK",
      CLIENT_GITHUB_TOKEN: "token",
    } as NodeJS.ProcessEnv,
    now: () => new Date("2026-07-20T12:01:00.000Z"),
    enqueueJob: async () => {},
  });
  await app.ready();
}

beforeEach(() => {
  vi.clearAllMocks();
  returningMock.mockResolvedValue([{ id: "11111111-1111-1111-1111-111111111111" }]);
  initClientMock.mockResolvedValue(undefined);
});
afterEach(async () => {
  await app?.close();
});

describe("POST /api/clients/register canonical v3", () => {
  it("returns the exact digest-bound acknowledgement Website-Bot verifies", async () => {
    await build(githubFetch());
    const payload = canonicalPayload();
    const res = await app.inject({
      method: "POST",
      url: "/api/clients/register",
      payload,
      headers: { ...AUTH, "idempotency-key": payload.contract_id },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({
      schema: "seo-bot.website-factory-registration-ack/v1",
      registered: true,
      maintenance_ready: true,
      client_id: payload.client.id,
      contract_id: payload.contract_id,
      contract_digest: payload.integrity.payload_digest,
      release_receipt_id: payload.proof.receipt_id,
      verified_repository: payload.site.repository.full_name,
      verified_branch: payload.site.repository.branch,
      verified_commit_sha: commit,
    });
    expect(initClientMock).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111");
    const inserted = valuesMock.mock.calls[0][0] as unknown as {
      config: { canonicalClientId?: string; site_deployment: { status?: string } };
      active?: boolean;
    };
    expect(inserted.config.canonicalClientId).toBe("canonical-client");
    expect(inserted.config.site_deployment.status).toBe("ready");
    expect(inserted.active).toBe(true);
    // The probes are stored beside verifiedAt, so a repeat can be acknowledged from the record.
    const stored = (
      inserted.config as unknown as {
        website_factory_handoff: { verifiedAt: string; probes: unknown };
      }
    ).website_factory_handoff;
    expect(stored.verifiedAt).toBe(body.acknowledged_at);
    expect(stored.probes).toEqual(body.probes);
  });

  it("answers 202 when readiness fails, with the client active and the probe recorded", async () => {
    await build(githubFetch({ repoStatus: 404 }));
    const res = await app.inject({
      method: "POST",
      url: "/api/clients/register",
      payload: canonicalPayload(),
      headers: AUTH,
    });
    expect(res.statusCode).toBe(202);
    // The "not ready" body is stable: exactly these keys.
    expect(res.json()).toEqual({
      registered: true,
      maintenance_ready: false,
      clientId: "11111111-1111-1111-1111-111111111111",
      error: "REPOSITORY_NOT_FOUND",
      probes: [{ name: "credential", ok: true, detail: "env://CLIENT_GITHUB_TOKEN" }],
    });
    const inserted = valuesMock.mock.calls[0][0] as unknown as {
      active?: boolean;
      config: {
        site_deployment: { status?: string; verifiedAt?: string };
        website_factory_handoff: { verifiedAt?: string; probes?: unknown };
        maintenance_readiness: { ready: boolean; code?: string; checkedAt?: string };
      };
    };
    // Surveillance is active; maintenance (the site-write side) is not.
    expect(inserted.active).toBe(true);
    expect(inserted.config.site_deployment.status).toBe("inactive");
    expect(inserted.config.site_deployment.verifiedAt).toBeUndefined();
    expect(inserted.config.website_factory_handoff.verifiedAt).toBeUndefined();
    expect(inserted.config.website_factory_handoff.probes).toBeUndefined();
    expect(inserted.config.maintenance_readiness).toMatchObject({
      ready: false,
      code: "REPOSITORY_NOT_FOUND",
      checkedAt: "2026-07-20T12:01:00.000Z",
    });
    expect(initClientMock).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111");
  });

  it("rejects tampering before database mutation", async () => {
    await build(githubFetch());
    const payload = canonicalPayload();
    const tampered = { ...payload, client: { ...payload.client, name: "Renamed Co" } };
    const res = await app.inject({
      method: "POST",
      url: "/api/clients/register",
      payload: tampered,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(400);
    expect(String(res.json().error)).toContain("digest");
    expect(insertMock).not.toHaveBeenCalled();
  });
});
