/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * The statements POST /api/clients/register writes with, on real Postgres.
 *
 * `tests/api/register-recovery.test.ts` proves the route's decisions over an
 * in-memory table that recognises these statements by their text and imitates
 * them. This file runs the same route on the real table: the upsert that must
 * replace nothing when another handoff stored first, whatever is in the stored
 * `emittedAt`, and the statement that takes queued baselines off the pending
 * list. GitHub and the queue stay doubles; no network.
 */

import { sql } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BASELINE_MONITORING_JOBS,
  type EnqueueMonitoringJob,
  pendingEnrollment,
} from "../../src/api/clients/monitoring-enrollment.js";
import { registerClientRoutes } from "../../src/api/clients/register.js";
import { githubFetch, sealedHandoff } from "../api/fixtures/website-handoff.js";
import { connect, dropClient, liveServicesUnavailable } from "./services.js";

const live = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock("../../src/core/database/index.js", async () => ({
  getDb: () => live.db,
  schema: await vi.importActual("../../src/core/database/schema.js"),
}));
vi.mock("../../src/llm/index.js", () => ({
  getLlmPort: () => ({ initClient: async () => undefined }),
}));

const skip = await liveServicesUnavailable();

const KEY = "registration-key";
const REPO = "Quantum-L9/live-site";
const DOMAIN = `live-registration-${Date.now()}.example`;
const OLDER = "2026-12-09T10:00:00.000Z";
const NEWER = "2026-12-09T11:00:00.000Z";
const NEWER_COMMIT = "9".repeat(40);

function handoff(options: Partial<Parameters<typeof sealedHandoff>[0]> = {}) {
  return sealedHandoff({
    clientId: "live-client",
    domain: DOMAIN,
    name: "Live",
    industry: "services",
    state: "TX",
    keyword: "live services",
    repo: REPO,
    deploymentUrl: `https://${DOMAIN}`,
    emittedAt: OLDER,
    ...options,
  });
}

describe.skipIf(skip)("client registration writes on real Postgres", () => {
  let ctx: ReturnType<typeof connect>;
  let app: FastifyInstance;
  let github: typeof fetch;
  const enqueue = vi.fn<EnqueueMonitoringJob>();

  async function row() {
    const result = await ctx.db.execute(
      sql`SELECT id, config, active FROM clients WHERE domain = ${DOMAIN}`,
    );
    return (
      result as unknown as {
        rows: Array<{ id: string; active: boolean; config: Record<string, unknown> }>;
      }
    ).rows[0];
  }

  const record = async () =>
    (await row()).config.website_factory_handoff as Record<string, unknown>;

  // Each request from its own address: the route's per-IP limit is not under test.
  let callers = 0;
  const nextCaller = () => {
    callers += 1;
    return `10.9.0.${callers}`;
  };
  const post = (payload: object) =>
    app
      .inject({
        method: "POST",
        url: "/api/clients/register",
        payload,
        headers: { authorization: `Bearer ${KEY}` },
        remoteAddress: nextCaller(),
      })
      .then((res) => res);

  beforeAll(async () => {
    ctx = connect();
    live.db = ctx.db;
    app = Fastify();
    await registerClientRoutes(app, {
      fetchImpl: (input, init) => github(input, init),
      env: {
        SEO_BOT_API_KEY: KEY,
        SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN",
        CLIENT_GITHUB_TOKEN: "token",
      } as NodeJS.ProcessEnv,
      enqueueJob: enqueue,
      now: () => new Date("2026-12-10T12:00:00.000Z"),
    });
    await app.ready();
  });

  beforeEach(async () => {
    enqueue.mockReset();
    enqueue.mockResolvedValue(undefined);
    github = githubFetch(REPO);
    const existing = await row();
    if (existing) await dropClient(ctx.db, existing.id);
  });

  afterAll(async () => {
    const existing = await row();
    if (existing) await dropClient(ctx.db, existing.id);
    await app.close();
    await ctx.pool.end();
  });

  it("does not let an older handoff replace a newer one that stored while it was probing", async () => {
    let release: () => void = () => {};
    let reached: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const probing = new Promise<void>((resolve) => {
      reached = resolve;
    });
    github = async (input) => {
      reached();
      await gate;
      return githubFetch(REPO, { repoStatus: 404 })(input);
    };
    const older = post(handoff());
    await probing;
    github = githubFetch(REPO, { head: NEWER_COMMIT });
    expect((await post(handoff({ emittedAt: NEWER, commit: NEWER_COMMIT }))).statusCode).toBe(201);
    const stored = await row();
    release();

    const res = await older;
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ registered: false, superseded: true });
    expect(await row()).toEqual(stored);
  });

  it("keeps exactly one registration, the newest, whatever order concurrent handoffs land in", async () => {
    const at = (minute: number) => `2026-12-09T10:0${minute}:00.000Z`;
    const answers = await Promise.all(
      [2, 0, 3, 1].map((minute) =>
        post(handoff({ emittedAt: at(minute), keyword: `keyword ${minute}` })),
      ),
    );
    for (const res of answers) expect([201, 409, 500]).toContain(res.statusCode);
    // Whatever each was answered, one that was acknowledged and is the newest acknowledged is stored.
    const acknowledged = [2, 0, 3, 1].filter((_, i) => answers[i].statusCode === 201);
    expect((await record()).emittedAt).toBe(at(Math.max(...acknowledged)));
  });

  it("updates over a stored emittedAt that no timestamp cast would accept", async () => {
    for (const emittedAt of ["garbage", 1, null, ["2026-01-01"]]) {
      await post(handoff());
      await ctx.db.execute(sql`
        UPDATE clients
        SET config = jsonb_set(
          jsonb_set(config, '{website_factory_handoff,emittedAt}', ${JSON.stringify(emittedAt)}::jsonb),
          '{website_factory_handoff,contractDigest}', '"other"'::jsonb)
        WHERE domain = ${DOMAIN}
      `);
      expect((await post(handoff())).statusCode).toBe(201);
      expect((await record()).emittedAt).toBe(OLDER);
    }
  });

  it("registers over a row an operator added, keeping its keys", async () => {
    // What `search-performance ... on` stores (src/operations/client.ts).
    const discoverability = {
      search_console_property: `sc-domain:${DOMAIN}`,
      search_console_reader: `reports@${DOMAIN}`,
      capabilities: { search_performance: true },
    };
    await ctx.db.execute(sql`
      INSERT INTO clients (name, domain, industry, active, config)
      VALUES ('Live', ${DOMAIN}, 'services', true, ${JSON.stringify({ ownerEmail: "owner@live.example", discoverability })}::jsonb)
    `);
    expect((await post(handoff())).statusCode).toBe(201);
    expect((await row()).config).toMatchObject({
      ownerEmail: "owner@live.example",
      canonicalClientId: "live-client",
      discoverability,
    });
  });

  it("takes only the queued baselines off the pending list, and a replay queues the rest", async () => {
    enqueue.mockImplementation(async (job) => {
      if (job.startsWith("aeo:") || job.startsWith("serp:")) throw new Error("redis down");
    });
    const payload = handoff();
    expect((await post(payload)).statusCode).toBe(201);
    expect(enqueue).toHaveBeenCalledTimes(BASELINE_MONITORING_JOBS.length);
    const owed = pendingEnrollment((await row()).config).map(({ job }) => job);
    expect(owed).toEqual(["serp:check-rankings", "aeo:check-citations"]);

    enqueue.mockReset();
    enqueue.mockResolvedValue(undefined);
    expect((await post(payload)).statusCode).toBe(201);
    expect(enqueue.mock.calls.map(([job]) => job)).toEqual(owed);
    expect((await row()).config.monitoring_enrollment).toEqual({ pending: [] });
  });
});
