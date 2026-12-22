import { sealWebsiteFactoryHandoff } from "@quantum-l9/bot-interop";
import { SQL } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  dbState,
  valuesMock,
  onConflictDoUpdateMock,
  returningMock,
  updateSetMock,
  initClientMock,
} = vi.hoisted(() => {
  /** The stored `clients` row for the handoff's domain, when a test sets one. */
  const dbState = { existing: [] as Array<{ id: string; active: boolean; config: unknown }> };
  const returningMock = vi.fn();
  const onConflictDoUpdateMock = vi.fn((..._args: unknown[]) => ({ returning: returningMock }));
  const valuesMock = vi.fn((..._args: unknown[]) => ({
    onConflictDoUpdate: onConflictDoUpdateMock,
  }));
  const updateSetMock = vi.fn((_set: { config: unknown }) => ({ where: async () => {} }));
  const initClientMock = vi.fn();
  return {
    dbState,
    valuesMock,
    onConflictDoUpdateMock,
    returningMock,
    updateSetMock,
    initClientMock,
  };
});

vi.mock("../../src/core/database/index.js", () => ({
  getDb: () => ({
    insert: () => ({ values: valuesMock }),
    update: () => ({ set: updateSetMock }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => dbState.existing }) }) }),
  }),
  schema: {
    clients: {
      domain: "clients.domain",
      id: "clients.id",
      config: "clients.config",
      active: "clients.active",
    },
  },
}));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/llm/index.js", () => ({
  getLlmPort: () => ({ initClient: initClientMock }),
}));

import {
  BASELINE_MONITORING_JOBS,
  baselineJobId,
  type EnqueueMonitoringJob,
  enrollmentPlan,
  FIRST_ACTIVATION_KEY,
  PAID_BASELINE_MONITORING_JOBS,
  RELEASE_BASELINE_MONITORING_JOBS,
} from "../../src/api/clients/monitoring-enrollment.js";
import { registerClientRoutes } from "../../src/api/clients/register.js";
import { settled } from "./fixtures/clients-table.js";

const KEY = "handoff-key";
const CLIENT_ROW_ID = "22222222-2222-2222-2222-222222222222";
const commit = "d".repeat(40);
const sourceDigest = "e".repeat(64);

/** The shape HandoffEmitterStage builds (Website-Bot buildWebsiteFactoryHandoffV3). */
function handoff(commitSha = commit, emittedAt = "2026-11-16T12:00:00.000Z") {
  return sealWebsiteFactoryHandoff({
    protocol: "l9.website-factory.handoff",
    schema_version: "3.0",
    contract_id: `quantumaipartners_com:build:${commitSha}`,
    emitted_at: emittedAt,
    client: {
      id: "quantumaipartners_com",
      domain: "https://quantumaipartners.com",
      name: "Quantum AI Partners",
      industry: "ai consulting",
    },
    seo: {
      target_keywords: [{ keyword: "ai consulting", priority: "high" }],
      competitor_urls: [],
    },
    site: {
      repository: {
        provider: "github",
        full_name: "Quantum-L9/quantumaipartners-site",
        repository_id: "987",
        branch: "main",
        commit_sha: commitSha,
        source_digest: sourceDigest,
        managed_manifest_path: ".l9/generated-manifest.json",
        editable_root: "src/pages",
        page_path_strategy: "directory-index-astro",
      },
      deployment: {
        provider: "vercel",
        project_id: "prj_q",
        deployment_id: "dpl_q",
        deployment_url: "https://quantumaipartners.com",
        state: "READY",
        requested_commit_sha: commitSha,
        observed_commit_sha: commitSha,
      },
      maintenance: {
        enabled: true,
        transport: "github-contents-api",
        github_credential_ref: "env://CLIENT_GITHUB_TOKEN",
        required_paths: [".l9/generated-manifest.json", "src/pages/index.astro"],
      },
    },
    proof: {
      receipt_id: "rcpt_q",
      receipt_status: "succeeded",
      source_digest: sourceDigest,
      dist_digest: "f".repeat(64),
      local_build_status: "passed",
      publication_status: "passed",
      deployment_status: "passed",
    },
  });
}

function readyGithub(commitSha = commit): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.endsWith("/repos/Quantum-L9/quantumaipartners-site"))
      return Response.json({ id: 987, full_name: "Quantum-L9/quantumaipartners-site" });
    if (url.includes("/git/ref/heads/main")) return Response.json({ object: { sha: commitSha } });
    if (url.includes("/contents/")) return Response.json({ sha: "file-sha" });
    return Response.json({}, { status: 500 });
  };
}

const unreachableGithub: typeof fetch = async () => Response.json({}, { status: 404 });

let app: FastifyInstance | undefined;

async function build(fetchImpl: typeof fetch, enqueueJob: EnqueueMonitoringJob) {
  vi.clearAllMocks();
  dbState.existing = [];
  returningMock.mockResolvedValue([{ id: CLIENT_ROW_ID }]);
  initClientMock.mockResolvedValue(undefined);
  app = Fastify();
  await registerClientRoutes(app, {
    fetchImpl,
    env: {
      SEO_BOT_API_KEY: KEY,
      SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN,CLIENT_VERCEL_HOOK",
      CLIENT_GITHUB_TOKEN: "token",
    } as NodeJS.ProcessEnv,
    enqueueJob,
    now: () => new Date("2026-11-18T00:00:00.000Z"),
  });
  await app.ready();
  return app;
}

/** Stores what the last registration wrote, as the row the next one reads. */
function storeLastWrite(active = true) {
  const written = valuesMock.mock.calls.at(-1)?.[0] as {
    config: Record<string, Record<string, unknown>>;
  };
  const settle = updateSetMock.mock.calls.at(-1)?.[0];
  const config = settle ? settled(written.config, settle) : written.config;
  dbState.existing = [{ id: CLIENT_ROW_ID, active, config }];
  return config;
}

/** The expected job id of each queued job: paid baselines per client, the rest per release. */
function expectedJobId(name: string, digest: string) {
  const paid = (PAID_BASELINE_MONITORING_JOBS as readonly string[]).includes(name);
  return baselineJobId(name, CLIENT_ROW_ID, paid ? FIRST_ACTIVATION_KEY : digest);
}

function post(server: FastifyInstance, payload: ReturnType<typeof handoff>) {
  return server.inject({
    method: "POST",
    url: "/api/clients/register",
    payload,
    headers: { authorization: `Bearer ${KEY}`, "idempotency-key": payload.contract_id },
  });
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("Website-Bot handoff → SEO-Bot monitoring enrollment", () => {
  it("queues one baseline run of every monitoring job on a first verified handoff", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    const server = await build(readyGithub(), enqueue);
    const payload = handoff();

    const res = await post(server, payload);

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      client_id: "quantumaipartners_com",
      contract_id: payload.contract_id,
      verified_commit_sha: commit,
    });
    expect(enqueue.mock.calls.map(([name]) => name)).toEqual([...BASELINE_MONITORING_JOBS]);
    for (const [name, data, opts] of enqueue.mock.calls) {
      expect(data).toMatchObject({
        clientId: CLIENT_ROW_ID,
        clientDomain: "quantumaipartners.com",
      });
      expect(opts.jobId).toBe(expectedJobId(name, payload.integrity.payload_digest));
      expect(opts.jobId).not.toContain(":");
    }
    // Monitoring only: the gated live-site write and outreach are never queued.
    const names = enqueue.mock.calls.map(([name]) => name);
    expect(names).not.toContain("serp:execute-surpass-plans");
    expect(names).not.toContain("links:process-outreach");
    // No site spec in this handoff: the discoverability verifier is not queued.
    expect(names).not.toContain("vitals:verify-discoverability");
    expect((valuesMock.mock.calls[0][0] as { active: boolean }).active).toBe(true);
  });

  it("repeats the acknowledgement for the same handoff after the branch head advanced: no probe, no write, nothing queued", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    let head = commit;
    const github = vi.fn<typeof fetch>((input) => readyGithub(head)(input));
    const server = await build(github, enqueue);
    const payload = handoff();

    const first = await post(server, payload);
    expect(first.statusCode).toBe(201);
    const stored = storeLastWrite();
    expect(stored.website_factory_handoff.probes).toEqual(first.json().probes);

    // Website-Bot (or anyone) pushed since; a fresh probe would now say COMMIT_MISMATCH.
    head = "9".repeat(40);
    github.mockClear();
    enqueue.mockClear();
    valuesMock.mockClear();
    initClientMock.mockClear();

    const second = await post(server, payload);

    expect(second.statusCode).toBe(201);
    expect(second.json()).toEqual(first.json());
    expect(github).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(initClientMock).not.toHaveBeenCalled();
  });

  it("does not repeat an acknowledgement the record cannot back", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    const github = vi.fn<typeof fetch>((input) => readyGithub()(input));
    const server = await build(github, enqueue);
    const payload = handoff();
    await post(server, payload);
    const stored = storeLastWrite();

    const cases: Array<Array<{ id: string; active: boolean; config: unknown }>> = [
      // A deactivated client is registered in full again.
      [{ id: CLIENT_ROW_ID, active: false, config: stored }],
      // A legacy verified row has no stored probes to answer with.
      [
        {
          id: CLIENT_ROW_ID,
          active: true,
          config: {
            ...stored,
            website_factory_handoff: { ...stored.website_factory_handoff, probes: undefined },
          },
        },
      ],
      // A stored failing probe is not an acknowledgement.
      [
        {
          id: CLIENT_ROW_ID,
          active: true,
          config: {
            ...stored,
            website_factory_handoff: {
              ...stored.website_factory_handoff,
              probes: [{ name: "credential", ok: false }],
            },
          },
        },
      ],
      // Another release's verification does not vouch for this one.
      [
        {
          id: CLIENT_ROW_ID,
          active: true,
          config: {
            ...stored,
            website_factory_handoff: {
              ...stored.website_factory_handoff,
              contractDigest: "0".repeat(64),
            },
          },
        },
      ],
    ];
    for (const existing of cases) {
      dbState.existing = existing;
      github.mockClear();
      const res = await post(server, payload);
      expect(res.statusCode).toBe(201);
      expect(github).toHaveBeenCalled();
    }
  });

  it("queues nothing paid when a new release of an active client is handed off", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    const otherCommit = "9".repeat(40);
    let head = commit;
    const server = await build((input) => readyGithub(head)(input), enqueue);
    await post(server, handoff());
    storeLastWrite();
    enqueue.mockClear();

    head = otherCommit;
    const release = handoff(otherCommit);
    const res = await post(server, release);

    expect(res.statusCode).toBe(201);
    const names = enqueue.mock.calls.map(([name]) => name);
    expect(names).toEqual([...RELEASE_BASELINE_MONITORING_JOBS]);
    for (const paid of PAID_BASELINE_MONITORING_JOBS) expect(names).not.toContain(paid);
    // The free baselines are keyed on the release, so this one earns fresh runs.
    const oldIds = BASELINE_MONITORING_JOBS.map((job) =>
      expectedJobId(job, handoff().integrity.payload_digest),
    );
    for (const [name, , opts] of enqueue.mock.calls) {
      expect(opts.jobId).toBe(expectedJobId(name, release.integrity.payload_digest));
      expect(oldIds).not.toContain(opts.jobId);
    }
  });

  it("keys a paid baseline on the client alone, so no release or retry can queue a second", () => {
    for (const job of PAID_BASELINE_MONITORING_JOBS) {
      const ids = ["a".repeat(64), "b".repeat(64)].map((digest) =>
        enrollmentPlan({ contractDigest: digest, firstActivation: true })
          .filter((item) => item.job === job)
          .map((item) => baselineJobId(item.job, CLIENT_ROW_ID, item.key)),
      );
      expect(ids[0]).toHaveLength(1);
      expect(ids[1]).toEqual(ids[0]);
    }
    expect(
      enrollmentPlan({ contractDigest: "a".repeat(64), firstActivation: false }).map((i) => i.job),
    ).toEqual([...RELEASE_BASELINE_MONITORING_JOBS]);
    expect(
      enrollmentPlan({
        contractDigest: "a".repeat(64),
        firstActivation: false,
        verifySiteSpecDigest: "c".repeat(64),
      }).at(-1),
    ).toEqual({ job: "vitals:verify-discoverability", key: "c".repeat(64) });
  });

  it("merges config on re-handoff so operator-set keys survive", async () => {
    const server = await build(readyGithub(), async () => {});
    await post(server, handoff());
    const set = (onConflictDoUpdateMock.mock.calls[0][0] as { set: { config: unknown } }).set;
    expect(set.config).toBeInstanceOf(SQL);
    // The inserted row (first registration) still carries the plain handoff config.
    const values = valuesMock.mock.calls[0][0] as { config: { canonicalClientId: string } };
    expect(values.config.canonicalClientId).toBe("quantumaipartners_com");
  });

  it("still acknowledges a verified handoff when the queue is unavailable", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {
      throw new Error("redis down");
    });
    const server = await build(readyGithub(), enqueue);
    const res = await post(server, handoff());
    expect(res.statusCode).toBe(201);
    expect(enqueue).toHaveBeenCalledTimes(BASELINE_MONITORING_JOBS.length);
  });

  it("does not acknowledge or claim an active client when the upsert did not succeed", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    for (const github of [readyGithub(), unreachableGithub]) {
      const server = await build(github, enqueue);
      returningMock.mockRejectedValueOnce(new Error("database unavailable"));
      const failed = await post(server, handoff());
      expect(failed.statusCode).toBe(500);
      returningMock.mockResolvedValueOnce([]);
      const empty = await post(server, handoff());
      expect(empty.statusCode).toBe(500);
      expect(enqueue).not.toHaveBeenCalled();
      expect(initClientMock).not.toHaveBeenCalled();
      await server.close();
    }
  });
});

describe("maintenance readiness is information, not the surveillance switch", () => {
  it("answers 202 on a failed probe with the client active and enrolled", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    const server = await build(unreachableGithub, enqueue);
    const payload = handoff();

    const res = await post(server, payload);

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      registered: true,
      maintenance_ready: false,
      clientId: CLIENT_ROW_ID,
      error: "REPOSITORY_NOT_FOUND",
      probes: [{ name: "credential", ok: true, detail: "env://CLIENT_GITHUB_TOKEN" }],
    });
    const written = valuesMock.mock.calls[0][0] as {
      active: boolean;
      config: Record<string, Record<string, unknown>>;
    };
    expect(written.active).toBe(true);
    const set = (
      onConflictDoUpdateMock.mock.calls[0][0] as { set: { active: boolean; name?: string } }
    ).set;
    expect(set.active).toBe(true);
    expect(written.config.maintenance_readiness).toMatchObject({
      ready: false,
      code: "REPOSITORY_NOT_FOUND",
      contractDigest: payload.integrity.payload_digest,
    });
    expect(written.config.site_deployment.status).toBe("inactive");
    expect(initClientMock).toHaveBeenCalledWith(CLIENT_ROW_ID);
    expect(enqueue.mock.calls.map(([name]) => name)).toEqual([...BASELINE_MONITORING_JOBS]);
  });

  it("probes again when a handoff that was not ready is re-sent, and queues nothing paid", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    let github = unreachableGithub;
    const server = await build((input, init) => github(input, init), enqueue);
    const payload = handoff();
    expect((await post(server, payload)).statusCode).toBe(202);
    storeLastWrite();
    enqueue.mockClear();

    github = readyGithub();
    const res = await post(server, payload);

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ maintenance_ready: true, verified_commit_sha: commit });
    expect(enqueue.mock.calls.map(([name]) => name)).toEqual([...RELEASE_BASELINE_MONITORING_JOBS]);
  });

  it("keeps a verified row's config and activation when a re-registration fails its probe", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    let github = readyGithub();
    const server = await build((input, init) => github(input, init), enqueue);
    expect((await post(server, handoff())).statusCode).toBe(201);
    const verified = storeLastWrite();
    onConflictDoUpdateMock.mockClear();
    enqueue.mockClear();

    // The next release cannot be probed (credential lapsed, repository gone, …).
    github = unreachableGithub;
    const release = handoff("9".repeat(40));
    const res = await post(server, release);

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({
      registered: true,
      maintenance_ready: false,
      clientId: CLIENT_ROW_ID,
      error: "REPOSITORY_NOT_FOUND",
    });
    const set = (
      onConflictDoUpdateMock.mock.calls[0][0] as {
        set: { active: boolean; config: SQL; name?: string; industry?: string };
      }
    ).set;
    // Never deactivated, and the row's identity columns are not rewritten.
    expect(set.active).toBe(true);
    expect(set).not.toHaveProperty("name");
    expect(set).not.toHaveProperty("industry");
    // The update merges only the failed attempt, not the unverified handoff.
    expect(set.config).toBeInstanceOf(SQL);
    // (The schema double's column is itself a string chunk; the JSON parameter is the other.)
    const params = set.config.queryChunks.filter(
      (chunk) => typeof chunk === "string" && chunk !== "clients.config",
    );
    expect(params).toHaveLength(1);
    const merged = JSON.parse(params[0] as string) as Record<string, Record<string, unknown>>;
    // (Beside it, the jobs this attempt queues: bookkeeping, not handoff content.)
    expect(Object.keys(merged)).toEqual(["maintenance_readiness", "monitoring_enrollment"]);
    expect(merged.maintenance_readiness).toMatchObject({
      ready: false,
      code: "REPOSITORY_NOT_FOUND",
      contractDigest: release.integrity.payload_digest,
    });
    // The monitoring jobs still see the verified handoff's config.
    for (const [, data] of enqueue.mock.calls) {
      const config = data.clientConfig as Record<string, Record<string, unknown>>;
      expect(config.website_factory_handoff).toEqual(verified.website_factory_handoff);
      expect(config.site_deployment).toEqual(verified.site_deployment);
    }
    expect(enqueue.mock.calls.map(([name]) => name)).toEqual([...RELEASE_BASELINE_MONITORING_JOBS]);
  });

  it("stores a newer handoff whose probe fails, without the earlier handoff's verification", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    let github = readyGithub();
    const server = await build((input, init) => github(input, init), enqueue);
    expect((await post(server, handoff())).statusCode).toBe(201);
    const verified = storeLastWrite();
    expect(verified.website_factory_handoff.verifiedAt).toEqual(expect.any(String));
    valuesMock.mockClear();
    onConflictDoUpdateMock.mockClear();
    enqueue.mockClear();

    github = unreachableGithub;
    const release = handoff("9".repeat(40), "2026-11-17T08:00:00.000Z");
    const res = await post(server, release);

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ registered: true, maintenance_ready: false });
    const written = valuesMock.mock.calls[0][0] as {
      config: Record<string, Record<string, unknown>>;
    };
    expect(written.config.website_factory_handoff).toMatchObject({
      contractDigest: release.integrity.payload_digest,
      emittedAt: "2026-11-17T08:00:00.000Z",
    });
    expect(written.config.website_factory_handoff).not.toHaveProperty("verifiedAt");
    expect(written.config.website_factory_handoff).not.toHaveProperty("probes");
    expect(written.config.site_deployment.status).toBe("inactive");
    // The update merges the handoff's own keys over the stored config (operator keys survive).
    const set = (
      onConflictDoUpdateMock.mock.calls[0][0] as {
        set: { active: boolean; config: SQL; name?: string };
      }
    ).set;
    expect(set.active).toBe(true);
    expect(set.name).toBe("Quantum AI Partners");
    expect(set.config.queryChunks.filter((chunk) => typeof chunk === "string")).toContain(
      "clients.config",
    );
    expect(JSON.stringify(set.config.queryChunks)).toContain("excluded.config");
    // An already-active client earns its release baselines, nothing paid.
    expect(enqueue.mock.calls.map(([name]) => name)).toEqual([...RELEASE_BASELINE_MONITORING_JOBS]);
    for (const [, data] of enqueue.mock.calls) {
      const config = data.clientConfig as Record<string, Record<string, unknown>>;
      expect(config.website_factory_handoff.contractDigest).toBe(release.integrity.payload_digest);
      expect(config.website_factory_handoff).not.toHaveProperty("verifiedAt");
    }

    // A replay of the new handoff is not acknowledged from the old handoff's probes.
    storeLastWrite();
    const replay = await post(server, release);
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toMatchObject({ registered: true, maintenance_ready: false });
  });

  /** The 409 a superseded handoff is answered with. */
  function supersededBody(storedContractId: string) {
    return {
      registered: false,
      superseded: true,
      error: "handoff superseded by a newer registration",
      clientId: CLIENT_ROW_ID,
      stored_contract_id: storedContractId,
    };
  }

  it("refuses an older handoff whose probe would fail: 409, no probe, no write, nothing queued", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    let github = unreachableGithub;
    const probe = vi.fn<typeof fetch>((input, init) => github(input, init));
    const server = await build(probe, enqueue);
    // The stored registration is itself unverified: recency, not verification, protects it.
    const current = handoff("9".repeat(40), "2026-11-17T08:00:00.000Z");
    expect((await post(server, current)).statusCode).toBe(202);
    storeLastWrite();
    valuesMock.mockClear();
    onConflictDoUpdateMock.mockClear();
    enqueue.mockClear();
    initClientMock.mockClear();
    probe.mockClear();

    const stale = handoff(commit, "2026-11-16T12:00:00.000Z");
    const res = await post(server, stale);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(supersededBody(current.contract_id));
    expect(probe).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(onConflictDoUpdateMock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(initClientMock).not.toHaveBeenCalled();

    // The same holds for a verified stored registration.
    github = readyGithub("9".repeat(40));
    expect((await post(server, current)).statusCode).toBe(201);
    storeLastWrite();
    valuesMock.mockClear();
    enqueue.mockClear();
    probe.mockClear();
    github = unreachableGithub;
    const again = await post(server, stale);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual(supersededBody(current.contract_id));
    expect(probe).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses an older handoff whose probe would pass: 409, no probe, no write, nothing queued", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    let github = readyGithub("9".repeat(40));
    const probe = vi.fn<typeof fetch>((input, init) => github(input, init));
    const server = await build(probe, enqueue);
    const current = handoff("9".repeat(40), "2026-11-17T08:00:00.000Z");
    expect((await post(server, current)).statusCode).toBe(201);
    storeLastWrite();
    valuesMock.mockClear();
    onConflictDoUpdateMock.mockClear();
    enqueue.mockClear();
    initClientMock.mockClear();
    probe.mockClear();

    // The branch was put back on the earlier commit; the earlier handoff is re-sent.
    github = readyGithub(commit);
    const stale = handoff(commit, "2026-11-16T12:00:00.000Z");
    const res = await post(server, stale);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(supersededBody(current.contract_id));
    expect(res.json()).not.toHaveProperty("maintenance_ready");
    expect(probe).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(onConflictDoUpdateMock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(initClientMock).not.toHaveBeenCalled();
  });

  it("treats a handoff as newer than a legacy row that records no emitted_at", async () => {
    const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
    let github = readyGithub();
    const server = await build((input, init) => github(input, init), enqueue);
    expect((await post(server, handoff())).statusCode).toBe(201);
    const verified = storeLastWrite();
    const { emittedAt: _emittedAt, ...legacyRecord } = verified.website_factory_handoff;
    dbState.existing = [
      {
        id: CLIENT_ROW_ID,
        active: true,
        config: { ...verified, website_factory_handoff: legacyRecord },
      },
    ];
    valuesMock.mockClear();
    onConflictDoUpdateMock.mockClear();

    github = unreachableGithub;
    // Even a handoff dated before the legacy row was verified.
    const release = handoff("9".repeat(40), "2026-01-01T00:00:00.000Z");
    const res = await post(server, release);

    expect(res.statusCode).toBe(202);
    const set = (onConflictDoUpdateMock.mock.calls[0][0] as { set: { name?: string } }).set;
    expect(set.name).toBe("Quantum AI Partners");
    const written = valuesMock.mock.calls[0][0] as {
      config: Record<string, Record<string, unknown>>;
    };
    expect(written.config.website_factory_handoff.contractDigest).toBe(
      release.integrity.payload_digest,
    );
    expect(written.config.website_factory_handoff).not.toHaveProperty("verifiedAt");
  });
});
