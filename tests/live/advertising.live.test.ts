/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * ADR-0029 on real Postgres: the tenant binding, the stored landing evidence, and that a
 * paid signal is kept once whatever happens around it. The routes and the security hook
 * are the real ones.
 */

import { eq, inArray, like, sql } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "advertising-live-suite-placeholder-key";
const live = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../../src/core/database/index.js", async () => {
  const [base, extensions] = await Promise.all([
    import("../../src/core/database/schema.js"),
    import("../../src/core/database/schema-extensions.js"),
  ]);
  return { schema: { ...base, ...extensions }, getDb: () => live.db, closeDb: async () => {} };
});
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({ ADVERTISING_BOT_API_KEY: KEY, NODE_ENV: "test", LOG_LEVEL: "silent" }),
}));

import {
  LANDING_RELEASE_PATH,
  PAID_SIGNAL_CONTRACT,
  PAID_SIGNAL_PATH,
  type PaidSignal,
  paidSignalId,
} from "../../src/api/advertising/contracts.js";
import { registerAdvertisingRoutes } from "../../src/api/advertising/index.js";
import { registerApiSecurity } from "../../src/api/security.js";
import { clients, jobExecutions } from "../../src/core/database/schema.js";
import { paidPerformanceSignals } from "../../src/core/database/schema-extensions.js";
import {
  JobExecutionLandingEvidenceStore,
  recordLandingEvidence,
} from "../../src/modules/web-vitals/landing-evidence.js";
import type { TransportReport } from "../../src/modules/web-vitals/transport-checks.js";
import { run } from "../../src/operations/client.js";
import { compileReportingQuery } from "../../src/reporting/query-compiler.js";
import { toDrizzleSql } from "../../src/reporting/query-gateway.js";
import { siteSpec } from "../modules/discoverability/fake-site.js";
import { connect, liveServicesUnavailable } from "./services.js";

const skip = await liveServicesUnavailable();
const RUN = `ads-${Date.now()}`;
const SUFFIX = `${RUN}.example`;
const A = { domain: `a.${SUFFIX}`, tenant: `${RUN}:a` };
const B = { domain: `b.${SUFFIX}`, tenant: `${RUN}:b` };
const now = () => Math.floor(Date.now() / 1000);

function signal(tenant: string, changes: Partial<PaidSignal> = {}): PaidSignal {
  const base = {
    tenant_ref: tenant,
    destination: "seo_bot" as const,
    observation_ref: "obs-1",
    operation_id: "op-1",
    topic_ref: "topic-1",
    clicks: 120,
    conversions: 4,
    conversion_evidence: "site_event" as const,
    window_start: now() - 7200,
    window_end: now() - 3600,
    emitted_at: now() - 60,
    expires_at: now() + 86_400,
    ...changes,
  };
  return { signal_id: paidSignalId(base), ...base };
}

describe.skipIf(skip)("the advertising contracts on real Postgres", () => {
  let ctx: ReturnType<typeof connect>;
  let app: FastifyInstance;
  const headers = { authorization: `Bearer ${KEY}` };

  const idOf = async (domain: string) =>
    (await ctx.db.select().from(clients).where(eq(clients.domain, domain)))[0].id;
  const landing = (tenant: string, url: string) =>
    app.inject({
      method: "GET",
      url: LANDING_RELEASE_PATH,
      headers,
      query: { tenant_ref: tenant, url },
    });
  const send = (s: PaidSignal) =>
    app.inject({
      method: "POST",
      url: PAID_SIGNAL_PATH,
      headers: { ...headers, "idempotency-key": s.signal_id },
      payload: { contract: PAID_SIGNAL_CONTRACT, signal: s },
    });
  const kept = (tenant: string) =>
    ctx.db
      .select()
      .from(paidPerformanceSignals)
      .where(eq(paidPerformanceSignals.tenantRef, tenant));

  async function clear() {
    const mine = ctx.db
      .select({ id: clients.id })
      .from(clients)
      .where(like(clients.domain, `%${SUFFIX}`));
    await ctx.db
      .delete(paidPerformanceSignals)
      .where(inArray(paidPerformanceSignals.clientId, mine));
    await ctx.db.delete(jobExecutions).where(inArray(jobExecutions.clientId, mine));
    await ctx.db.delete(clients).where(like(clients.domain, `%${SUFFIX}`));
  }

  /** Records a release of `/` and `/offer` for one client, as registration does. */
  async function release(domain: string, contractId: string, recordedAt = new Date()) {
    const config = {
      last_production_release: {
        contractId,
        readyAt: new Date(recordedAt.getTime() - 60_000).toISOString(),
        recordedAt: recordedAt.toISOString(),
        routes: ["/", "/offer"].map((path) => ({ path, content_digest: "d".repeat(64) })),
        comparison: { comparedWith: null, unchanged: [], known: [] },
        siteSpec: { origin: `https://${domain}`, digest: "spec-1" },
      },
      discoverability: { site_spec_digest: "spec-1" },
    };
    await ctx.db
      .update(clients)
      .set({ config: sql`coalesce(${clients.config}, '{}') || ${JSON.stringify(config)}::jsonb` })
      .where(eq(clients.domain, domain));
  }

  async function verify(
    domain: string,
    findings: Parameters<typeof recordLandingEvidence>[1]["report"]["findings"] = [],
  ) {
    const [row] = await ctx.db.select().from(clients).where(eq(clients.domain, domain));
    return recordLandingEvidence(new JobExecutionLandingEvidenceStore(), {
      clientId: row.id,
      clientConfig: row.config,
      startedAt: new Date(),
      spec: siteSpec({
        origin: `https://${domain}`,
        pages: [
          { path: "/", indexable: true },
          { path: "/offer", indexable: true },
        ],
      }),
      report: { findings, transport: {} as TransportReport, contractVersion: "1.3.0" },
    });
  }

  beforeAll(async () => {
    ctx = connect();
    live.db = ctx.db;
    app = Fastify();
    registerApiSecurity(app);
    await registerAdvertisingRoutes(app);
  });
  beforeEach(async () => {
    await clear();
    for (const { domain, tenant } of [A, B]) {
      await run(["add", domain, "Site", "consulting"]);
      await run(["advertising", domain, "on", tenant]);
    }
  });
  afterAll(async () => {
    await clear();
    await app.close();
    await ctx.pool.end();
  });

  it("finds the verdict of the release on record, and drops it with the next one", async () => {
    const url = `https://${A.domain}/offer`;
    expect((await landing(A.tenant, url)).json()).toMatchObject({ reason: "no_release" });

    await release(A.domain, "a:build:1");
    const pending = await landing(A.tenant, url);
    expect(pending.statusCode).toBe(503);
    expect(pending.json()).toMatchObject({ outcome: "unavailable" });

    expect(await verify(A.domain)).toBe("recorded");
    const found = (await landing(A.tenant, url)).json();
    expect(found).toMatchObject({
      outcome: "found",
      release: { tenant_ref: A.tenant, url, release_ref: "a:build:1", verification: "pass" },
    });
    expect(found.release.valid_until).toBeGreaterThan(now());

    // The newest check answers: the page broke since.
    await verify(A.domain, [
      { checkId: "page.public_200", status: "fail", url, detail: "status 500" },
    ]);
    expect((await landing(A.tenant, url)).json()).toMatchObject({
      release: { verification: "fail" },
      provenance: { checks: ["page.public_200"] },
    });

    await release(A.domain, "a:build:2", new Date(Date.now() - 3 * 3_600_000));
    expect((await landing(A.tenant, url)).json()).toMatchObject({
      outcome: "missing",
      reason: "not_verified",
    });
  });

  it("never answers one tenant with another's page or client", async () => {
    await release(B.domain, "b:build:1");
    await verify(B.domain);
    const url = `https://${B.domain}/offer`;
    expect((await landing(B.tenant, url)).json()).toMatchObject({ outcome: "found" });

    const before = (await landing(A.tenant, url)).json();
    expect(before).toMatchObject({ outcome: "missing", reason: "no_release" });
    await release(A.domain, "a:build:1");
    await verify(A.domain);
    expect((await landing(A.tenant, url)).json()).toMatchObject({ reason: "page_not_in_release" });
  });

  it("answers only while exactly one active client is bound to the tenant", async () => {
    const url = `https://${A.domain}/`;
    const status = async () => (await landing(A.tenant, url)).statusCode;
    expect(await status()).toBe(200);
    expect((await landing(`${RUN}:nobody`, url)).statusCode).toBe(403);

    await expect(run(["advertising", B.domain, "on", A.tenant])).rejects.toThrow("another tenant");
    await run(["advertising", B.domain, "off", B.tenant]);
    await expect(run(["advertising", B.domain, "on", A.tenant])).rejects.toThrow("already bound");

    // Two rows that hold the name all the same are ambiguous, and nobody is answered.
    const config = { advertising: { tenant_ref: A.tenant } };
    await ctx.db.update(clients).set({ config }).where(eq(clients.domain, B.domain));
    expect(await status()).toBe(403);
    await ctx.db.update(clients).set({ config: {} }).where(eq(clients.domain, B.domain));
    expect(await status()).toBe(200);

    await ctx.db.update(clients).set({ active: false }).where(eq(clients.domain, A.domain));
    expect(await status()).toBe(403);
    await expect(run(["advertising", B.domain, "on", A.tenant])).rejects.toThrow("already bound");
    await run(["advertising", A.domain, "off", A.tenant]);
    await expect(run(["advertising", A.domain, "on", A.tenant])).rejects.toThrow("not an active");
  });

  it("keeps a signal once: repeated, sent ten times at once, and sent again when expired", async () => {
    const s = signal(A.tenant);
    const answers = await Promise.all(Array.from({ length: 10 }, () => send(s)));
    const outcomes = answers.map((res) => res.json().outcome).sort();
    expect(outcomes).toEqual(["accepted", ...Array(9).fill("known")]);
    const [row, ...more] = await kept(A.tenant);
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      signalId: s.signal_id,
      clientId: await idOf(A.domain),
      clicks: 120,
      windowEnd: new Date(s.window_end * 1000),
    });

    vi.useFakeTimers({ toFake: ["Date"], now: (s.expires_at + 1) * 1000 });
    try {
      expect((await send(s)).json().outcome).toBe("known");
      const late = await send({ ...signal(A.tenant, { observation_ref: "late" }), ...times(s) });
      expect(late.json()).toMatchObject({ outcome: "rejected", reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
    expect(await kept(A.tenant)).toEqual([row]);
  });

  it("refuses other content under a kept id, and leaves what was kept", async () => {
    const s = signal(A.tenant);
    await send(s);
    const before = await kept(A.tenant);
    const changed = await send({ ...s, conversions: 400 });
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ outcome: "rejected", reason: "conflicting_payload" });
    expect(await kept(A.tenant)).toEqual(before);
  });

  it("gives no outcome when the database goes away, and accepts the repeat", async () => {
    const s = signal(A.tenant);
    const broken = connect();
    await broken.pool.end();
    live.db = broken.db;
    const lost = await send(s);
    live.db = ctx.db;
    expect(lost.statusCode).toBe(500);
    expect(lost.json()).not.toHaveProperty("outcome");
    expect((await send(s)).json().outcome).toBe("accepted");
  });

  it("knows a kept signal after its tenant moved to another client", async () => {
    const s = signal(A.tenant);
    await send(s);
    await run(["advertising", A.domain, "off", A.tenant]);
    await run(["advertising", B.domain, "off", B.tenant]);
    await run(["advertising", B.domain, "on", A.tenant]);
    expect((await send(s)).json().outcome).toBe("known");
    expect(await kept(A.tenant)).toHaveLength(1);
  });

  it("changes nothing but its own row", async () => {
    const state = async () => ({
      jobs: await ctx.db.select().from(jobExecutions),
      clients: await ctx.db.select().from(clients),
    });
    const before = await state();
    await send(signal(A.tenant));
    expect(await state()).toEqual(before);
  });

  it("shows the kept signal in the reports, and the agent audience nothing that names anyone", async () => {
    await send(signal(A.tenant));
    const read = async (audience: "operator" | "agent") => {
      const compiled = compileReportingQuery(
        { view: "paid_performance_signals", filters: { client_id: await idOf(A.domain) } },
        audience,
      );
      return (await ctx.db.execute(toDrizzleSql(compiled))).rows;
    };
    const [operator] = await read("operator");
    expect(operator).toMatchObject({ clicks: "120", domain: A.domain, topic_ref: "topic-1" });
    const [agent] = await read("agent");
    expect(Object.keys(agent).sort()).toEqual([
      "clicks",
      "conversion_evidence",
      "conversions",
      "expires_at",
      "received_at",
      "window_end",
      "window_start",
    ]);
  });
});

const times = ({ window_start, window_end, emitted_at, expires_at }: PaidSignal) => ({
  window_start,
  window_end,
  emitted_at,
  expires_at,
});
