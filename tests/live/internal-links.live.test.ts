/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * The live link graph through a real Postgres: stored, read back, and read by
 * the extractor's SQL. The fakes elsewhere cannot show that `jsonb` keeps the
 * graph, that only the newest row counts, or that a tenant sees only its own.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();
const ctx = skip ? null : connect();
vi.mock("../../src/core/database/index.js", async (original) => ({
  ...(await original<typeof import("../../src/core/database/index.js")>()),
  getDb: () => ctx?.db,
}));

import { internalLinkExtractor } from "../../src/intelligence/internal-link-signal.js";
import type { SignalCandidate } from "../../src/intelligence/types.js";
import {
  buildLiveLinkGraph,
  type LivePage,
} from "../../src/modules/web-vitals/internal-link-graph.js";
import {
  JobExecutionLinkGraphStore,
  LINK_GRAPH_JOB,
  recordLinkGraph,
} from "../../src/modules/web-vitals/link-graph-store.js";

const page = (path: string, to: string[], read = true): LivePage => ({
  path,
  indexable: true,
  title: path,
  h1: path,
  anchors: read ? to.map((href) => ({ href, region: "contextual" as const })) : null,
});
const graph = (home: string[], read = true) =>
  buildLiveLinkGraph({
    origin: "https://live.example",
    hosts: new Set(["live.example"]),
    pages: [page("/", home), page("/contact/", ["/"], read)],
    protectedPaths: [],
  });

const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();

describe.skipIf(skip)("the live link graph in Postgres", () => {
  const store = new JobExecutionLinkGraphStore();
  let clientId: string;
  let otherId: string;
  const db = () => {
    if (!ctx) throw new Error("no database");
    return ctx.db;
  };
  const signals = async (id: string): Promise<SignalCandidate[]> => {
    const result = (await db().execute(internalLinkExtractor.query(id))) as unknown as {
      rows: Record<string, unknown>[];
    };
    return result.rows.flatMap((row) => internalLinkExtractor.mapRow(row, id) ?? []);
  };

  beforeAll(async () => {
    clientId = await seedClient(db(), `live-links-${Date.now()}`);
    otherId = await seedClient(db(), `live-links-other-${Date.now()}`);
  });
  beforeEach(async () => {
    await db().execute(sql`DELETE FROM job_executions WHERE job_name = ${LINK_GRAPH_JOB}
      AND client_id IN (${clientId}::uuid, ${otherId}::uuid)`);
  });
  afterAll(async () => {
    if (!ctx) return;
    await db().execute(sql`DELETE FROM job_executions WHERE job_name = ${LINK_GRAPH_JOB}
      AND client_id IN (${clientId}::uuid, ${otherId}::uuid)`);
    await dropClient(db(), clientId);
    await dropClient(db(), otherId);
    await ctx.pool.end();
  });

  it("reads back what it stored, and proposes the missing link for this client only", async () => {
    await recordLinkGraph(store, clientId, graph([]), at(0));
    expect((await store.last(clientId))?.graph).toEqual(graph([]));
    const [signal, ...rest] = await signals(clientId);
    expect(rest).toEqual([]);
    expect(signal).toMatchObject({
      entityId: "/",
      severity: "high",
      evidence: { edit: { fault: "no_content_link", to: "/contact/" } },
    });
    expect(await signals(otherId)).toEqual([]);
  });

  it("goes quiet once a newer graph shows the link, and records that it closed", async () => {
    await recordLinkGraph(store, clientId, graph([]), at(1));
    const change = await recordLinkGraph(store, clientId, graph(["/contact/"]), at(0));
    expect(change).toEqual({ closed: ["no_content_link /contact/"], opened: [] });
    expect(await signals(clientId)).toEqual([]);
  });

  it("proposes nothing from an old graph or from one that missed a page", async () => {
    await recordLinkGraph(store, clientId, graph([]), at(8));
    expect(await signals(clientId)).toEqual([]);
    await recordLinkGraph(store, clientId, graph([], false), at(0));
    expect(await signals(clientId)).toEqual([]);
  });

  it("compares with the last graph that read every page, and only with this client's", async () => {
    await recordLinkGraph(store, clientId, graph([]), at(2));
    await recordLinkGraph(store, clientId, graph([], false), at(1));
    expect((await store.last(clientId))?.graph.complete).toBe(false);
    expect(await store.last(otherId)).toBeNull();
    const change = await recordLinkGraph(store, clientId, graph(["/contact/"]), at(0));
    expect(change?.closed).toEqual(["no_content_link /contact/"]);
  });

  it("proposes nothing from a graph older than the last release", async () => {
    await recordLinkGraph(store, clientId, graph([]), at(1));
    const released = (daysAgo: number) =>
      db().execute(sql`UPDATE clients SET config = jsonb_set(coalesce(config, '{}'::jsonb),
        '{last_production_release}', ${JSON.stringify({ readyAt: at(daysAgo) })}::jsonb)
        WHERE id = ${clientId}::uuid`);
    await released(2);
    expect(await signals(clientId)).toHaveLength(1);
    await released(0);
    expect(await signals(clientId)).toEqual([]);
  });
});
