/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * A client as `client-add` leaves it, on real Postgres: every job completes, buys nothing and
 * says that it had nothing to work on. A request that leaves fails the test.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ db: undefined as unknown, logged: [] as unknown[][] }));
vi.mock("../../src/core/database/index.js", async () => {
  const schema = {
    ...(await import("../../src/core/database/schema.js")),
    ...(await import("../../src/core/database/schema-extensions.js")),
  };
  return { schema, getDb: () => seen.db, closeDb: async () => {} };
});
vi.mock("../../src/core/logger.js", () => {
  const log = (...line: unknown[]) => void seen.logged.push(line);
  return { createModuleLogger: () => ({ info: log, warn: log, error: log, debug: log }) };
});
vi.mock("axios", () => {
  const refuse = async (url: string) => {
    throw new Error(`a request left: ${url}`);
  };
  return { default: { get: refuse, post: refuse, isAxiosError: () => false } };
});

import { NOTHING_TO_DO } from "../../src/core/nothing-to-do.js";
import { registerAeoHandlers } from "../../src/modules/aeo-geo/index.js";
import { registerBehaviorHandlers } from "../../src/modules/behavior-intelligence/index.js";
import { registerLinkHandlers } from "../../src/modules/link-building/index.js";
import { registerSerpHandlers } from "../../src/modules/serp-intelligence/index.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();
const handlers = new Map<string, (job: unknown) => Promise<void>>();
const scheduler = {
  registerHandler: (name: string, handler: (job: unknown) => Promise<void>) =>
    void handlers.set(name, handler),
} as never;
for (const register of [
  registerSerpHandlers,
  registerAeoHandlers,
  registerLinkHandlers,
  registerBehaviorHandlers,
])
  register(scheduler);

const JOBS: ReadonlyArray<[job: string, reason: RegExp]> = [
  ["serp:check-rankings", /no search terms/],
  ["serp:competitor-analysis", /no search terms/],
  ["serp:generate-surpass-plan", /no competitor analysis/],
  ["aeo:check-citations", /no answer engine|no search term/],
  ["aeo:optimize-faqs", /no content plan/],
  ["links:discover-prospects", /no competitor was seen/],
  ["links:process-outreach", /no prospect is ready/],
  ["behavior:pull-engagement", /no PostHog data/],
  ["behavior:generate-insights", /PostHog key|engagement data/],
];

describe.skipIf(skip)("jobs of a client without search terms", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId = "";

  beforeAll(async () => {
    ctx = connect();
    seen.db = ctx.db;
    clientId = await seedClient(ctx.db, `nothing-${Date.now()}`);
  });
  afterAll(async () => {
    await dropClient(ctx.db, clientId);
    await ctx.pool.end();
  });

  it.each(JOBS)("%s says that it had nothing to do, and why", async (name, reason) => {
    seen.logged = [];
    const clientConfig = { targetKeywords: [], services: [], industry: "consulting" };
    await handlers.get(name)?.({
      name,
      data: { clientId, clientDomain: "nothing.example", clientConfig },
    });
    expect(seen.logged.filter(([, message]) => message === NOTHING_TO_DO)).toEqual([
      [
        expect.objectContaining({ jobName: name, reason: expect.stringMatching(reason) }),
        NOTHING_TO_DO,
      ],
    ]);
  });
});
