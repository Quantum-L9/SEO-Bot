/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

/**
 * What POST /api/clients/register does when a registration does not go through
 * undisturbed: another handoff stores first, the queue is down, the sender's
 * clock is wrong, or the domain belongs to another client. The table double
 * keeps state across requests and honours the upsert's own condition; the same
 * statements run on real Postgres in tests/live/registration.live.test.ts.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientsTable } from "./fixtures/clients-table.js";

const state = vi.hoisted(() => ({ table: undefined as unknown }));
const initClientMock = vi.hoisted(() => vi.fn(async (_clientId: string) => undefined));

vi.mock("../../src/core/database/index.js", async () => ({
  getDb: () => (state.table as ClientsTable).db,
  schema: await vi.importActual("../../src/core/database/schema.js"),
}));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/llm/index.js", () => ({ getLlmPort: () => ({ initClient: initClientMock }) }));

import {
  BASELINE_MONITORING_JOBS,
  type EnqueueMonitoringJob,
  PAID_BASELINE_MONITORING_JOBS,
  pendingEnrollment,
  RELEASE_BASELINE_MONITORING_JOBS,
} from "../../src/api/clients/monitoring-enrollment.js";
import { EMITTED_AT_MAX_AHEAD_MS, registerClientRoutes } from "../../src/api/clients/register.js";
import { githubFetch, HANDOFF_COMMIT, sealedHandoff } from "./fixtures/website-handoff.js";

const KEY = "registration-key";
const REPO = "Quantum-L9/recovery-site";
const NOW = new Date("2026-12-10T12:00:00.000Z");
const OLDER = "2026-12-09T10:00:00.000Z";
const NEWER = "2026-12-09T11:00:00.000Z";
const OTHER_COMMIT = "9".repeat(40);

function handoff(options: Partial<Parameters<typeof sealedHandoff>[0]> = {}) {
  return sealedHandoff({
    clientId: "recovery-client",
    domain: "https://www.recovery.example/",
    name: "Recovery",
    industry: "services",
    state: "TX",
    keyword: "recovery services",
    repo: REPO,
    deploymentUrl: "https://www.recovery.example",
    emittedAt: OLDER,
    ...options,
  });
}

/** A handoff sealed as a sender that skipped bot-interop's own validation would. */
const unvalidated = (emittedAt: unknown) =>
  handoff({ unvalidated: true, extra: { emitted_at: emittedAt } });

let app: FastifyInstance;
let table: ClientsTable;
let github: typeof fetch;
const githubSpy = vi.fn<typeof fetch>((input, init) => github(input, init));
const enqueue = vi.fn<EnqueueMonitoringJob>(async () => {});
const queuedJobs = () => enqueue.mock.calls.map(([name]) => name);

beforeEach(async () => {
  vi.clearAllMocks();
  enqueue.mockImplementation(async () => {});
  table = new ClientsTable();
  state.table = table;
  github = githubFetch(REPO);
  app = Fastify();
  await registerClientRoutes(app, {
    fetchImpl: githubSpy,
    env: {
      SEO_BOT_API_KEY: KEY,
      SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN",
      CLIENT_GITHUB_TOKEN: "token",
    } as NodeJS.ProcessEnv,
    enqueueJob: enqueue,
    now: () => NOW,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

function post(payload: object) {
  // `.then` sends it now: a light-my-request chain is lazy until awaited.
  return app
    .inject({
      method: "POST",
      url: "/api/clients/register",
      payload,
      headers: { authorization: `Bearer ${KEY}` },
    })
    .then((res) => res);
}

/** Holds one handoff's first GitHub call until released; everything else passes. */
function holdFirstProbe(inner: typeof fetch) {
  let release: () => void = () => {};
  let reached: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const probing = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let held = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    if (!held) {
      held = true;
      reached();
      await gate;
    }
    return inner(input, init);
  };
  return { fetchImpl, probing, release };
}

const record = () => table.row?.config.website_factory_handoff as Record<string, unknown>;

describe("two handoffs for one domain in flight together", () => {
  for (const [name, olderProbe] of [
    ["passes", githubFetch(REPO)],
    ["fails", githubFetch(REPO, { repoStatus: 404 })],
  ] as const) {
    it(`refuses the older one with 409 when a newer one stored first and its own probe ${name}`, async () => {
      const older = handoff({ keyword: "old keyword" });
      const newer = handoff({ emittedAt: NEWER, commit: OTHER_COMMIT });
      const { fetchImpl, probing, release } = holdFirstProbe(olderProbe);
      github = fetchImpl;
      // The older handoff has read the empty table and is waiting on GitHub...
      const pendingOlder = post(older);
      await probing;
      // ...while the newer one registers from start to finish.
      github = githubFetch(REPO, { head: OTHER_COMMIT });
      expect((await post(newer)).statusCode).toBe(201);
      const afterNewer = structuredClone(table.row);
      enqueue.mockClear();

      github = fetchImpl;
      release();
      const res = await pendingOlder;

      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        registered: false,
        superseded: true,
        error: "handoff superseded by a newer registration",
        clientId: "client-row-1",
        stored_contract_id: newer.contract_id,
      });
      // The newer registration is exactly as it was stored: verified and ready.
      expect(table.row).toEqual(afterNewer);
      expect(record().emittedAt).toBe(NEWER);
      expect(record().verifiedAt).toEqual(expect.any(String));
      expect(table.row?.config.site_deployment).toMatchObject({ status: "ready" });
      expect(enqueue).not.toHaveBeenCalled();
    });
  }

  it("compares emitted_at as instants, whatever offset each was written with", async () => {
    // 10:30Z, although it sorts after "…T11:00:00.000Z" as text.
    const older = handoff({ emittedAt: "2026-12-09T12:30:00.000+02:00" });
    const { fetchImpl, probing, release } = holdFirstProbe(githubFetch(REPO));
    github = fetchImpl;
    const pendingOlder = post(older);
    await probing;
    github = githubFetch(REPO, { head: OTHER_COMMIT });
    await post(handoff({ emittedAt: NEWER, commit: OTHER_COMMIT }));
    github = fetchImpl;
    release();
    expect((await pendingOlder).statusCode).toBe(409);
    expect(record().emittedAt).toBe(NEWER);
  });

  it("stores the newer one when the older one stored first, probing GitHub once", async () => {
    const newer = handoff({ emittedAt: NEWER, commit: OTHER_COMMIT });
    const { fetchImpl, probing, release } = holdFirstProbe(
      githubFetch(REPO, { head: OTHER_COMMIT }),
    );
    github = fetchImpl;
    const pendingNewer = post(newer);
    await probing;
    github = githubFetch(REPO);
    expect((await post(handoff())).statusCode).toBe(201);
    githubSpy.mockClear();
    enqueue.mockClear();
    github = fetchImpl;
    release();

    expect((await pendingNewer).statusCode).toBe(201);
    expect(record().contractId).toBe(newer.contract_id);
    // The held repository call came before the clear; branch and two paths follow, once each.
    expect(githubSpy).toHaveBeenCalledTimes(3);
    // Decided again against the stored row: the client is active, so nothing paid.
    expect(queuedJobs()).toEqual([...RELEASE_BASELINE_MONITORING_JOBS]);
  });

  it("gives up without claiming a client when every write loses to another handoff", async () => {
    await post(handoff());
    let n = 0;
    const insert = table.db.insert;
    table.db.insert = () => {
      // Another handoff lands between every read and write.
      if (table.row) {
        n += 1;
        table.row.config.website_factory_handoff = { ...record(), contractDigest: `rival-${n}` };
      }
      return insert();
    };
    enqueue.mockClear();
    const res = await post(handoff({ emittedAt: NEWER }));
    expect(res.statusCode).toBe(500);
    expect(n).toBe(3);
    expect(record().contractDigest).toBe("rival-3");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("registers over a stored emittedAt that is missing, not a string or unparseable", async () => {
    for (const emittedAt of [undefined, null, 1, ["2026-01-01"], "garbage"]) {
      await post(handoff());
      if (!table.row) throw new Error("no row");
      table.row.config.website_factory_handoff = JSON.parse(
        JSON.stringify({ ...record(), contractDigest: "other", emittedAt }),
      );
      const res = await post(handoff());
      expect(res.statusCode).toBe(201);
      expect(record().emittedAt).toBe(OLDER);
    }
  });
});

describe("a baseline that could not be queued", () => {
  it("is queued once by a replay, from the record, without probing GitHub", async () => {
    enqueue.mockRejectedValue(new Error("redis down"));
    const payload = handoff();
    const first = await post(payload);
    expect(first.statusCode).toBe(201);
    expect(pendingEnrollment(table.row?.config).map(({ job }) => job)).toEqual([
      ...BASELINE_MONITORING_JOBS,
    ]);
    const firstIds = enqueue.mock.calls.map(([, , opts]) => opts.jobId);

    enqueue.mockReset();
    enqueue.mockResolvedValue(undefined);
    githubSpy.mockClear();
    initClientMock.mockClear();
    const replay = await post(payload);

    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(first.json());
    expect(githubSpy).not.toHaveBeenCalled();
    expect(queuedJobs()).toEqual([...BASELINE_MONITORING_JOBS]);
    // The same job ids, so even a job that did reach the queue is not run twice.
    expect(enqueue.mock.calls.map(([, , opts]) => opts.jobId)).toEqual(firstIds);
    expect(initClientMock).toHaveBeenCalledWith("client-row-1");
    expect(pendingEnrollment(table.row?.config)).toEqual([]);

    // Nothing is owed any more: a further replay queues and writes nothing.
    enqueue.mockClear();
    const writes = table.writes.length;
    expect((await post(payload)).statusCode).toBe(201);
    expect(enqueue).not.toHaveBeenCalled();
    expect(table.writes).toHaveLength(writes);
  });

  it("stays owed only for the jobs that failed", async () => {
    enqueue.mockImplementation(async (job) => {
      if (job === "aeo:check-citations") throw new Error("redis hiccup");
    });
    const payload = handoff();
    await post(payload);
    expect(pendingEnrollment(table.row?.config).map(({ job }) => job)).toEqual([
      "aeo:check-citations",
    ]);
    enqueue.mockReset();
    enqueue.mockResolvedValue(undefined);
    await post(payload);
    expect(queuedJobs()).toEqual(["aeo:check-citations"]);
  });

  it("is recorded before the first job is queued, so a crash in between loses nothing", async () => {
    let atFirstEnqueue: unknown;
    enqueue.mockImplementation(async () => {
      atFirstEnqueue ??= pendingEnrollment(table.row?.config).map(({ job }) => job);
    });
    await post(handoff());
    expect(atFirstEnqueue).toEqual([...BASELINE_MONITORING_JOBS]);
    expect(pendingEnrollment(table.row?.config)).toEqual([]);
  });

  it("is queued with the next release when that comes first, and only once", async () => {
    enqueue.mockRejectedValue(new Error("redis down"));
    await post(handoff());
    enqueue.mockReset();
    enqueue.mockResolvedValue(undefined);
    github = githubFetch(REPO, { head: OTHER_COMMIT });
    const release = handoff({ emittedAt: NEWER, commit: OTHER_COMMIT });
    expect((await post(release)).statusCode).toBe(201);
    // The old release's free baselines are superseded by the new release's own.
    expect(queuedJobs()).toEqual([
      ...RELEASE_BASELINE_MONITORING_JOBS,
      ...PAID_BASELINE_MONITORING_JOBS,
    ]);
    expect(pendingEnrollment(table.row?.config)).toEqual([]);
  });

  it("is not guessed at for a row that carries no enrollment record", () => {
    for (const config of [
      undefined,
      {},
      { monitoring_enrollment: null },
      { monitoring_enrollment: { pending: "serp:check-rankings" } },
      { monitoring_enrollment: { pending: [{ job: "serp:execute-surpass-plans", key: "x" }] } },
    ]) {
      expect(pendingEnrollment(config)).toEqual([]);
    }
  });
});

describe("emitted_at is bounded by the server clock", () => {
  const ahead = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

  it("refuses one ahead of the clock by more than the tolerance, and stores nothing", async () => {
    for (const emittedAt of [
      ahead(24 * 60 * 60_000),
      ahead(EMITTED_AT_MAX_AHEAD_MS + 1),
      "9999-12-31T00:00:00.000Z",
    ]) {
      const res = await post(handoff({ emittedAt }));
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ registered: false, error: "invalid emitted_at" });
      expect(res.json().detail).toContain("5 minutes ahead of the server clock");
    }
    expect(table.row).toBeUndefined();
    expect(githubSpy).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    // A release after them is therefore not superseded.
    expect((await post(handoff())).statusCode).toBe(201);
  });

  it("accepts one ahead by no more than the tolerance", async () => {
    const res = await post(handoff({ emittedAt: ahead(EMITTED_AT_MAX_AHEAD_MS) }));
    expect(res.statusCode).toBe(201);
  });

  it("refuses one that is not a parseable string", async () => {
    for (const emittedAt of [1, ["2026-01-01T00:00:00.000Z"], {}, null, "", "not a date"]) {
      const res = await post(unvalidated(emittedAt));
      expect(res.statusCode).toBe(400);
      expect(res.json().registered).toBe(false);
    }
    expect(table.row).toBeUndefined();
  });
});

describe("a domain registered to another client", () => {
  it("refuses a handoff for a different client.id and leaves the row as it is", async () => {
    await post(handoff());
    const before = structuredClone(table.row);
    enqueue.mockClear();
    githubSpy.mockClear();
    const res = await post(handoff({ clientId: "other-client", name: "Other", emittedAt: NEWER }));
    expect(res.statusCode).toBe(409);
    // The body does not say whose domain it is.
    expect(res.json()).toEqual({
      registered: false,
      error: "domain registered to another client",
    });
    expect(table.row).toEqual(before);
    expect(githubSpy).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("lets the first handoff claim a row an operator added without a canonical client", async () => {
    table.row = {
      id: "client-row-1",
      domain: "recovery.example",
      name: "Recovery",
      active: true,
      config: { ownerEmail: "owner@recovery.example" },
    };
    const res = await post(handoff());
    expect(res.statusCode).toBe(201);
    expect(table.row.config).toMatchObject({
      canonicalClientId: "recovery-client",
      ownerEmail: "owner@recovery.example",
    });
    expect(record().contractId).toBe(`recovery-client:build:${HANDOFF_COMMIT}`);
  });
});
