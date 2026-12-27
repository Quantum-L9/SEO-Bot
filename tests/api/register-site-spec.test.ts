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
  const state = { existing: [] as Array<{ id?: string; active?: boolean; config: unknown }> };
  const returning = vi.fn(async () => [{ id: "client-uuid-1" }]);
  const onConflictDoUpdate = vi.fn(() => ({ returning }));
  const values = vi.fn((..._args: unknown[]) => ({ onConflictDoUpdate }));
  const insert = vi.fn(() => ({ values }));
  const limit = vi.fn(async () => state.existing);
  // Awaited without a limit, it is the search for this site's other rows: there are none.
  const where = vi.fn(() => {
    const rows: Promise<never[]> & { limit?: typeof limit } = Promise.resolve([]);
    rows.limit = limit;
    return rows;
  });
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  const updateSet = vi.fn((_set: { config: unknown }) => ({ where: async () => {} }));
  const update = vi.fn(() => ({ set: updateSet }));
  return { state, insert, values, select, update, updateSet, onConflictDoUpdate };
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

import type { EnqueueMonitoringJob } from "../../src/api/clients/monitoring-enrollment.js";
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
import { settled } from "./fixtures/clients-table.js";
import {
  HANDOFF_COMMIT as commit,
  githubFetch,
  type HandoffOptions,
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

function handoff(
  spec?: unknown,
  emittedAt = "2026-12-05T12:00:00.000Z",
  unvalidated = false,
  more: Partial<HandoffOptions> = {},
) {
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
    ...more,
    extra: { ...(spec !== undefined ? { discoverability_site_spec: spec } : {}), ...more.extra },
  });
}

let app: FastifyInstance;
const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
const VERIFY_JOB = "vitals:verify-discoverability";
const queuedJobs = () => enqueue.mock.calls.map(([name]) => name);

/** The route, with or without the verifier's contract source configured. */
async function mount(
  contractSource: string | null = contractPath,
  fetchImpl: typeof fetch = githubFetch(REPO),
) {
  await app?.close();
  app = Fastify();
  await registerClientRoutes(app, {
    fetchImpl,
    env: {
      SEO_BOT_API_KEY: KEY,
      SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN",
      CLIENT_GITHUB_TOKEN: "token",
      ...(contractSource === null ? {} : { DISCOVERABILITY_CONTRACT_SOURCE: contractSource }),
    } as NodeJS.ProcessEnv,
    enqueueJob: enqueue,
    now: () => new Date("2026-12-08T00:00:00.000Z"),
  });
  await app.ready();
}

beforeEach(async () => {
  vi.clearAllMocks();
  db.state.existing = [];
  await mount();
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

function asRecord(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf("object");
  return value as Record<string, unknown>;
}

/** Makes the config just written, its queued jobs settled, the active client's stored row. */
function storeAsExisting(config: Record<string, unknown> = storedConfig()) {
  const settle = db.updateSet.mock.calls.at(-1)?.[0];
  db.state.existing = [
    { id: "client-uuid-1", active: true, config: settle ? settled(config, settle) : config },
  ];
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

  it("queues the verifier now for a new spec, keyed on the spec, with the stored config", async () => {
    await register(handoff(handoffSpec()));
    const block = storedConfig().discoverability as Record<string, unknown>;
    const verify = enqueue.mock.calls.filter(([name]) => name === VERIFY_JOB);
    expect(verify).toHaveLength(1);
    const [, data, opts] = verify[0];
    expect(opts.jobId).toContain(String(block.site_spec_digest).slice(0, 32));
    expect(opts.jobId).not.toContain(":");
    expect(capabilityGate(data as { clientId: string; clientConfig: unknown }, "verify")).toBe(
      true,
    );
  });

  it("switches verify on with no contract source configured, so the queued run fails closed", async () => {
    for (const source of [null, "  "]) {
      vi.clearAllMocks();
      await mount(source);
      const res = await register(handoff(handoffSpec()));
      expect(res.statusCode).toBe(201);
      const config = storedConfig();
      expect(config.discoverability_site_spec_status).toBe("provided");
      expect(capabilityEnabled(config, "verify")).toBe(true);
      // The run is not skipped as capability_disabled: it reports the missing
      // source, which the job routes as its critical finding (ADR-0020).
      const verify = enqueue.mock.calls.find(([name]) => name === VERIFY_JOB);
      expect(verify).toBeDefined();
      const data = verify?.[1] as { clientId: string; clientConfig: unknown };
      expect(capabilityGate(data, "verify")).toBe(true);
      const outcome = await runDiscoverabilityVerification(data.clientConfig, source ?? undefined);
      expect(outcome.status).toBe("contract_unavailable");
    }
  });

  it("needs no second handoff once the contract source is configured", async () => {
    await mount(null);
    const payload = handoff(handoffSpec());
    expect((await register(payload)).statusCode).toBe(201);
    const config = storedConfig();
    storeAsExisting();
    await mount();
    vi.clearAllMocks();
    // The same handoff again is answered from the record; verify is already on.
    expect((await register(payload)).statusCode).toBe(201);
    expect(db.values).not.toHaveBeenCalled();
    expect(capabilityEnabled(config, "verify")).toBe(true);
    const outcome = await runDiscoverabilityVerification(config, contractPath, {
      fetchImpl: fakeFetch(goodSite()),
      lookup: publicLookup,
    });
    expect(outcome.status).toBe("verified");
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
    expect(queuedJobs()).not.toContain(VERIFY_JOB);
  });

  it("switches verify off for a spec an earlier handoff stored, and keeps the spec", async () => {
    await register(handoff(handoffSpec()));
    const first = storedConfig();
    expect(capabilityEnabled(first, "verify")).toBe(true);
    // The operator enabled submission between the two handoffs.
    const firstBlock = first.discoverability as Record<string, unknown>;
    storeAsExisting({
      ...first,
      discoverability: { ...firstBlock, capabilities: { verify: true, submit: true } },
    });
    vi.clearAllMocks();

    const res = await register(handoff(undefined, "2026-12-06T09:00:00.000Z"));

    expect(res.statusCode).toBe(201);
    const config = storedConfig();
    expect(config.discoverability_site_spec_status).toBe("site_spec_unavailable");
    expect(capabilityEnabled(config, "verify")).toBe(false);
    expect(capabilityEnabled(config, "submit")).toBe(true);
    const block = config.discoverability as Record<string, unknown>;
    expect(block.site_spec).toEqual(firstBlock.site_spec);
    expect(block.site_spec_digest).toBe(firstBlock.site_spec_digest);
    expect(queuedJobs()).not.toContain(VERIFY_JOB);
  });

  it("leaves a hand-written operator block untouched", async () => {
    storeAsExisting({
      discoverability: { ...handoffSpec(), capabilities: { verify: true } },
    });
    const res = await register(handoff());
    expect(res.statusCode).toBe(201);
    const config = storedConfig();
    expect(config.discoverability_site_spec_status).toBe("site_spec_unavailable");
    // Nothing is written under `discoverability`, so the merge keeps the operator's block.
    expect(config).not.toHaveProperty("discoverability");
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
    expect(queuedJobs()).toContain(VERIFY_JOB);
    // The operator enabled submission between the two handoffs.
    db.state.existing = [
      {
        id: "client-uuid-1",
        active: true,
        config: { discoverability: { ...first, capabilities: { verify: true, submit: true } } },
      },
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
    // A changed spec is verified now, under its own key, not at the next 12-hour cron.
    const changedVerify = enqueue.mock.calls.filter(([name]) => name === VERIFY_JOB);
    expect(changedVerify).toHaveLength(1);
    expect(changedVerify[0][2].jobId).toContain(String(second.site_spec_digest).slice(0, 32));
    expect(changedVerify[0][2].jobId).not.toContain(String(first.site_spec_digest).slice(0, 32));
    // The same spec again produces the same digest and records no new change.
    db.state.existing = [
      { id: "client-uuid-1", active: true, config: { discoverability: second } },
    ];
    const third = await registeredBlock(changedSpec, "2026-12-07T09:00:00.000Z");
    expect(third.site_spec_digest).toBe(second.site_spec_digest);
    expect(third.site_spec_change).toEqual(second.site_spec_change);
    // An unchanged spec queues no verifier run and nothing paid.
    expect(queuedJobs()).not.toContain(VERIFY_JOB);
    expect(queuedJobs()).not.toContain("serp:check-rankings");
    expect(queuedJobs()).not.toContain("aeo:check-citations");
  });

  it("checks every new production release once, with the site spec unchanged (ADR-0029)", async () => {
    const release = (commitSha: string, emittedAt: string, target = "production") =>
      handoff(handoffSpec(), emittedAt, false, {
        commit: commitSha,
        extra: {
          release: {
            target,
            ready_at: emittedAt,
            content_digest_schema: "l9.route-content-digest/v1",
            routes: ["/", "/about"].map((path) => ({ path, content_digest: "d".repeat(64) })),
          },
        },
      });
    /** Registers it and returns the key of each check it queued. */
    async function checksOf(payload: ReturnType<typeof release>) {
      vi.clearAllMocks();
      await mount(contractPath, githubFetch(REPO, { head: payload.site.repository.commit_sha }));
      const res = await register(payload);
      expect(res.statusCode).toBe(201);
      return enqueue.mock.calls.filter(([name]) => name === VERIFY_JOB).map(([, , o]) => o.jobId);
    }

    const first = release(commit, "2026-12-05T12:00:00.000Z");
    const [firstCheck, ...none] = await checksOf(first);
    expect(none).toEqual([]);
    expect(firstCheck).toContain(first.integrity.payload_digest.slice(0, 32));
    // When it was recorded is this server's time, and not the release's own.
    expect(storedConfig().last_production_release).toMatchObject({
      contractId: first.contract_id,
      readyAt: "2026-12-05T12:00:00.000Z",
      recordedAt: "2026-12-08T00:00:00.000Z",
      siteSpec: {
        origin: ORIGIN,
        digest: asRecord(storedConfig().discoverability).site_spec_digest,
      },
    });

    storeAsExisting();
    const second = release("9".repeat(40), "2026-12-06T12:00:00.000Z");
    expect(await checksOf(second)).toEqual([
      expect.stringContaining(second.integrity.payload_digest.slice(0, 32)),
    ]);
    storeAsExisting();
    expect(await checksOf(second)).toEqual([]);
    const preview = release("8".repeat(40), "2026-12-07T12:00:00.000Z", "preview");
    expect(await checksOf(preview)).toEqual([]);
    // Its spec is stored for the client; what the release came with is left alone.
    expect(storedConfig()).not.toHaveProperty("last_production_release");
  });

  it("still queues a release's check that the queue was down for, on a preview that follows", async () => {
    const digest = "e".repeat(64);
    const { site_spec_digest } = await registeredBlock(handoffSpec());
    db.state.existing = [
      {
        id: "client-uuid-1",
        active: true,
        config: {
          discoverability: { ...asRecord(storedConfig().discoverability), site_spec_digest },
          monitoring_enrollment: { pending: [{ job: VERIFY_JOB, key: digest }] },
        },
      },
    ];
    await registeredBlock(handoffSpec(), "2026-12-06T09:00:00.000Z");
    const [check] = enqueue.mock.calls.filter(([name]) => name === VERIFY_JOB);
    expect(check[2].jobId).toContain(digest.slice(0, 32));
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

  it("a newer changed spec is stored and verified even when the maintenance probe fails", async () => {
    const first = await registeredBlock(handoffSpec());
    const verified = storedConfig();
    expect(asRecord(verified.website_factory_handoff).verifiedAt).toEqual(expect.any(String));
    // The operator set a key of their own between the two handoffs.
    storeAsExisting({ ...verified, ownerEmail: "owner@site.example" });

    // GitHub is unavailable when the next release is handed off.
    await mount(contractPath, githubFetch(REPO, { repoStatus: 503 }));
    vi.clearAllMocks();
    const changedSpec = handoffSpec({ pages: [{ path: "/", indexable: true }] });
    const newer = handoff(changedSpec, "2026-12-06T09:00:00.000Z");
    const res = await register(newer);

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ registered: true, maintenance_ready: false });
    const values = db.values.mock.calls[0]?.[0] as { active: boolean };
    expect(values.active).toBe(true);
    const set = (
      db.onConflictDoUpdate.mock.calls as unknown as Array<[{ set: Record<string, unknown> }]>
    )[0][0].set;
    expect(set.active).toBe(true);
    expect(set.name).toBe("Site Example");

    // The new spec replaced the stored one, and the change is recorded.
    const stored = storedConfig();
    const block = asRecord(stored.discoverability);
    expect(block.site_spec).toMatchObject(changedSpec);
    expect(block.site_spec_digest).not.toBe(first.site_spec_digest);
    expect(block.site_spec_change).toMatchObject({
      previous_digest: first.site_spec_digest,
      digest: block.site_spec_digest,
      changed_at: "2026-12-06T09:00:00.000Z",
    });
    // The stored handoff is the new one, and nothing claims it was verified.
    const record = asRecord(stored.website_factory_handoff);
    expect(record.contractDigest).toBe(newer.integrity.payload_digest);
    expect(record.emittedAt).toBe("2026-12-06T09:00:00.000Z");
    expect(record).not.toHaveProperty("verifiedAt");
    expect(record).not.toHaveProperty("probes");
    const deployment = asRecord(stored.site_deployment);
    expect(deployment.status).toBe("inactive");
    expect(deployment.verifiedCommitSha).toBeUndefined();
    expect(deployment).not.toHaveProperty("verifiedAt");
    expect(stored.maintenance_readiness).toMatchObject({ ready: false });
    // Operator keys are not in what the handoff writes, so the JSONB merge keeps them.
    expect(stored).not.toHaveProperty("ownerEmail");

    // The changed spec is verified now; nothing paid is queued for an active client.
    const verify = enqueue.mock.calls.filter(([name]) => name === VERIFY_JOB);
    expect(verify).toHaveLength(1);
    expect(verify[0][2].jobId).toContain(String(block.site_spec_digest).slice(0, 32));
    expect(queuedJobs()).not.toContain("serp:check-rankings");
    expect(queuedJobs()).not.toContain("aeo:check-citations");

    // A replay of the new handoff is not acknowledged from the old handoff's probes.
    storeAsExisting({ ...stored, ownerEmail: "owner@site.example" });
    vi.clearAllMocks();
    const replay = await register(newer);
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toMatchObject({ registered: true, maintenance_ready: false });
    expect(replay.json()).not.toHaveProperty("verified_commit_sha");
    expect(asRecord(storedConfig().website_factory_handoff)).not.toHaveProperty("verifiedAt");
    expect(queuedJobs()).not.toContain(VERIFY_JOB);
  });
});
