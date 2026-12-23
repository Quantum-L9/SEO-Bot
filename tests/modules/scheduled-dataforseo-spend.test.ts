/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Scheduled DataForSEO spend: every paid call of a scheduled job is reserved on
 * the spend ledger, a refused reservation stops the job, and the keyword set of
 * one run is bounded. The real client, gate and ledger run against a temporary
 * directory; axios is a double, so nothing is dispatched.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnrecoverableError } from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  dir: "",
  config: {
    DATAFORSEO_LOGIN: "login",
    DATAFORSEO_PASSWORD: "pass",
    DATAFORSEO_TIMEOUT_MS: 90_000,
    SERP_MAX_KEYWORDS_PER_RUN: 100,
    DISCOVERABILITY_MAX_KEYWORDS: 2,
    DEFAULT_CLIENT_MONTHLY_BUDGET: 200,
    DEFAULT_CLIENT_WEEKLY_CEILING: 100,
    GLOBAL_MONTHLY_HARD_CEILING: 2000,
    DAILY_SPEND_CAP: undefined as number | undefined,
  },
  post: vi.fn(),
  warn: vi.fn(),
  sendAlert: vi.fn(),
  previousRanking: [] as Array<{ position: number }>,
  extractJson: vi.fn(),
  inserts: [] as Array<{ table: string; values: Record<string, unknown> }>,
  competitors: [] as Array<{ domain: string }>,
  /** Rows of the last-checked query, by table. */
  lastChecked: {} as Record<string, Array<{ keyword: string; at: Date }>>,
}));

vi.mock("axios", () => ({
  default: {
    post: state.post,
    get: vi.fn(),
    isAxiosError: (e: unknown) => typeof e === "object" && e !== null && "isAxiosError" in e,
  },
}));
vi.mock("../../src/core/config.js", () => ({ getConfig: () => state.config }));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: state.warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/build-intelligence/spend-ledger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/build-intelligence/spend-ledger.js")>()),
  defaultSpendLedgerDir: () => state.dir,
}));
vi.mock("../../src/llm/module-calls.js", () => ({
  extractJson: state.extractJson,
  generateText: vi.fn(),
}));
vi.mock("../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert: state.sendAlert, sendWeeklyReport: vi.fn() }),
}));
// The monitor is off unless a client's capability is on; the gate has its own suite.
vi.mock("../../src/modules/web-vitals/discoverability-job.js", () => ({
  capabilityGate: () => true,
  notifyVerificationOutcome: vi.fn(),
  runDiscoverabilityVerification: vi.fn(),
}));
vi.mock("../../src/modules/web-vitals/discoverability-site-spec.js", () => ({
  monitoringTargetFromClient: () => ({ productionOrigin: "https://client.example" }),
}));
vi.mock("../../src/core/database/index.js", () => {
  const rows = (result: unknown[]) => {
    const p = Promise.resolve(result) as Promise<unknown> & Record<string, () => unknown>;
    for (const m of ["from", "where", "orderBy", "limit"]) p[m] = () => p;
    return p;
  };
  const table = (name: string) =>
    new Proxy({}, { get: (_t, column) => (column === "__table" ? name : {}) });
  return {
    getDb: () => ({
      // Only the last-checked query names its columns; other reads find nothing.
      select: (columns?: unknown) =>
        columns
          ? {
              from: (t: { __table: string }) => ({
                where: () => ({ groupBy: async () => state.lastChecked[t.__table] ?? [] }),
              }),
            }
          : rows(state.previousRanking),
      selectDistinct: () => rows(state.competitors),
      insert: (t: { __table: string }) => ({
        values: async (values: Record<string, unknown>) => {
          state.inserts.push({ table: t.__table, values });
        },
      }),
    }),
    schema: new Proxy({}, { get: (_t, name) => table(String(name)) }),
  };
});

import {
  buildSpendSummary,
  reserveDirectSpendEntry,
} from "../../src/build-intelligence/spend-ledger.js";
import { LlmSpendRefusedError } from "../../src/llm/errors.js";
import { registerLinkHandlers } from "../../src/modules/link-building/index.js";
import {
  competitorAnalysisKeywords,
  registerSerpHandlers,
  UNRANKED_COMPETITOR_KEYWORDS,
} from "../../src/modules/serp-intelligence/index.js";
import { scheduledRunId } from "../../src/services/scheduled-dataforseo.js";
import type { TargetKeyword } from "../../src/types/index.js";

type Handler = (job: unknown) => Promise<void>;
const handlers = new Map<string, Handler>();
const scheduler = {
  registerHandler: (name: string, handler: Handler) => handlers.set(name, handler),
} as never;
registerSerpHandlers(scheduler);
registerLinkHandlers(scheduler);

const ORGANIC = "/serp/google/organic/live/advanced";
const CLIENT = "client-1";

function run(jobName: string, clientConfig: Record<string, unknown> = {}): Promise<void> {
  const handler = handlers.get(jobName);
  if (!handler) throw new Error(`no handler for ${jobName}`);
  return handler({ data: { clientId: CLIENT, clientDomain: "client.example", clientConfig } });
}

const keywords = (names: string[], priority = "medium") =>
  names.map((keyword) => ({ keyword, priority }));

/** A provider response that reports no cost, so the call is never settled. */
const serpWithoutCost = async () => ({
  data: {
    status_code: 20000,
    tasks: [
      {
        status_code: 20000,
        result: [
          {
            item_types: ["organic"],
            items: [{ type: "organic", url: "https://rival.example/a", rank_absolute: 1 }],
          },
        ],
      },
    ],
  },
});

/** Endpoints and keywords dispatched, in order. */
const sentKeywords = () =>
  state.post.mock.calls
    .filter(([url]) => String(url).endsWith(ORGANIC))
    .map(([, body]) => (body as Array<{ keyword: string }>)[0]?.keyword);

const spend = (jobName: string, clientId = CLIENT) =>
  buildSpendSummary({ dir: state.dir, clientId, buildId: scheduledRunId(jobName) });

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), "scheduled-spend-"));
  state.inserts = [];
  state.competitors = [];
  state.lastChecked = {};
  state.previousRanking = [];
  state.sendAlert.mockReset();
  state.config.SERP_MAX_KEYWORDS_PER_RUN = 100;
  state.config.DEFAULT_CLIENT_WEEKLY_CEILING = 100;
  state.config.DAILY_SPEND_CAP = undefined;
  state.warn.mockReset();
  state.extractJson.mockReset().mockResolvedValue([]);
  state.post.mockReset().mockImplementation(async (url: string) => {
    const organic = [
      {
        type: "organic",
        url: "https://rival.example/a",
        rank_absolute: 1,
        title: "t",
        description: "d",
      },
    ];
    const cost = url.endsWith(ORGANIC) ? 0.004 : 0.01;
    return {
      data: {
        status_code: 20000,
        cost,
        tasks: [{ status_code: 20000, result: [{ item_types: ["organic"], items: organic }] }],
      },
    };
  });
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
    fn();
    return 0 as never;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(state.dir, { recursive: true, force: true });
});

describe("the ledger records scheduled spend", () => {
  it("serp:check-rankings: one reservation per keyword, settled at the reported cost", async () => {
    await run("serp:check-rankings", { targetKeywords: keywords(["a", "b"]) });
    expect(spend("serp:check-rankings").by_provider.dataforseo).toEqual({
      calls: 2,
      reserved_usd: 0.008,
      actual_usd: 0.008,
      settled_calls: 2,
    });
  });

  it("serp:competitor-analysis: SERP, two pages and two backlink profiles per keyword", async () => {
    await run("serp:competitor-analysis", { targetKeywords: keywords(["a"], "high") });
    expect(spend("serp:competitor-analysis").by_provider.dataforseo?.calls).toBe(
      state.post.mock.calls.length,
    );
    expect(state.post.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(spend("serp:competitor-analysis").actual_usd).toBeGreaterThan(0);
  });

  it("links:discover-prospects: priced at its row limit, request shape unchanged", async () => {
    state.competitors = [{ domain: "rival.example" }];
    state.extractJson.mockResolvedValue({ score: 0 });
    await run("links:discover-prospects");
    expect(state.post).toHaveBeenCalledTimes(1);
    expect(state.post.mock.calls[0]?.[0]).toBe(
      "https://api.dataforseo.com/v3/backlinks/backlinks/live",
    );
    expect(state.post.mock.calls[0]?.[1]).toEqual([
      {
        target: "rival.example",
        mode: "as_is",
        limit: 50,
        order_by: ["rank,desc"],
        filters: [["dofollow", "=", true], "and", ["rank", ">=", 20]],
      },
    ]);
    expect(spend("links:discover-prospects")).toMatchObject({
      calls: 1,
      reserved_usd: 0.0258,
      unpriced_calls: 0,
    });
  });

  it("uses one run id per job and ISO week, so a repeated run adds to the same total", async () => {
    expect(scheduledRunId("serp:check-rankings", new Date("2026-12-21T06:00:00Z"))).toBe(
      "scheduled:serp:check-rankings:2026-W52",
    );
    expect(scheduledRunId("serp:check-rankings", new Date("2026-12-27T23:00:00Z"))).toBe(
      "scheduled:serp:check-rankings:2026-W52",
    );
    expect(scheduledRunId("serp:check-rankings", new Date("2026-12-28T00:00:00Z"))).toBe(
      "scheduled:serp:check-rankings:2026-W53",
    );
    await run("serp:check-rankings", { targetKeywords: keywords(["a"]) });
    await run("serp:check-rankings", { targetKeywords: keywords(["a"]) });
    expect(spend("serp:check-rankings").calls).toBe(2);
  });
});

describe("client identity on the ledger", () => {
  it("shares the client's ceilings with its builds, under the canonical id", async () => {
    // A build of the same client has used the week's budget.
    reserveDirectSpendEntry({
      dir: state.dir,
      clientId: "acme-roofing",
      buildId: "build-1",
      usd: 99.999,
      ceilings: { monthlyUsd: 200, weeklyUsd: 100, globalMonthlyUsd: 2000 },
      now: new Date(),
    });
    await expect(
      run("serp:check-rankings", {
        canonicalClientId: " acme-roofing ",
        targetKeywords: keywords(["a"]),
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(state.post).not.toHaveBeenCalled();
  });

  it.each([
    "serp:check-rankings",
    "serp:competitor-analysis",
    "serp:discoverability-rank-monitor",
    "links:discover-prospects",
  ])("%s records under the canonical id, and the database id without one", async (jobName) => {
    state.competitors = [{ domain: "rival.example" }];
    state.extractJson.mockResolvedValue({ score: 0 });
    const targetKeywords = keywords(["a"]);
    await run(jobName, { canonicalClientId: "acme-roofing", targetKeywords });
    expect(spend(jobName, "acme-roofing").calls).toBeGreaterThan(0);
    expect(spend(jobName).calls).toBe(0);
    await run(jobName, { canonicalClientId: "  ", targetKeywords });
    expect(spend(jobName).calls).toBeGreaterThan(0);
  });
});

describe("a refused budget stops the job", () => {
  it("serp:check-rankings: keeps what it paid for, sends nothing more, fails unrecoverably", async () => {
    state.config.DEFAULT_CLIENT_WEEKLY_CEILING = 0.009;
    const failure = await run("serp:check-rankings", {
      targetKeywords: keywords(["a", "b", "c", "d"]),
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(UnrecoverableError);
    expect((failure as Error).message).toMatch(/SPEND_CAP_REFUSED.*DEFAULT_CLIENT_WEEKLY_CEILING/);
    expect((failure as Error).message).toContain("2 of 4 keywords checked");
    expect(sentKeywords()).toEqual(["a", "b"]);
    // No empty ranking row was written for a keyword that was never checked.
    const stored = state.inserts.filter((i) => i.table === "serpRankings");
    expect(stored.map((i) => i.values.keyword)).toEqual(["a", "b"]);
  });

  it("a second run in the same week starts from what the first one spent", async () => {
    state.config.DEFAULT_CLIENT_WEEKLY_CEILING = 0.009;
    await run("serp:check-rankings", { targetKeywords: keywords(["a", "b"]) });
    await expect(
      run("serp:check-rankings", { targetKeywords: keywords(["a", "b"]) }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(sentKeywords()).toEqual(["a", "b"]);
  });

  it("DAILY_SPEND_CAP bounds a scheduled job too", async () => {
    state.config.DAILY_SPEND_CAP = 0.004;
    await expect(
      run("serp:check-rankings", { targetKeywords: keywords(["a", "b"]) }),
    ).rejects.toThrow(/DAILY_SPEND_CAP/);
    expect(sentKeywords()).toEqual(["a"]);
  });

  it("serp:competitor-analysis: an unsettled backlink call is not free at the ceiling", async () => {
    // SERP 0.004 + two pages 0.0003 fit; the first backlink summary (0.024036) does not.
    state.config.DEFAULT_CLIENT_WEEKLY_CEILING = 0.025;
    state.post.mockImplementation(serpWithoutCost);
    await expect(
      run("serp:competitor-analysis", { targetKeywords: keywords(["a"], "high") }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    const sent = state.post.mock.calls.map(([url]) => String(url));
    expect(sent.filter((url) => url.endsWith("/backlinks/summary/live"))).toEqual([]);
    expect(spend("serp:competitor-analysis").unpriced_calls).toBe(0);
  });

  it("serp:competitor-analysis: keeps the SERP result it paid for, and stores no gap", async () => {
    state.config.DEFAULT_CLIENT_WEEKLY_CEILING = 0.004;
    await expect(
      run("serp:competitor-analysis", { targetKeywords: keywords(["a", "b"], "critical") }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(sentKeywords()).toEqual(["a"]);
    expect(state.inserts).toEqual([
      {
        table: "serpRankings",
        values: expect.objectContaining({ clientId: CLIENT, keyword: "a", position: null }),
      },
      {
        table: "competitorSnapshots",
        values: expect.objectContaining({ keyword: "a", competitorDomain: "rival.example" }),
      },
    ]);
  });

  it.each([
    ["serp:check-rankings", 100],
    ["serp:competitor-analysis", 0.004],
  ])("%s alerts on a rank drop it records", async (jobName, ceiling) => {
    state.config.DEFAULT_CLIENT_WEEKLY_CEILING = ceiling;
    state.previousRanking = [{ position: 2 }];
    state.post.mockResolvedValue({
      data: {
        status_code: 20000,
        cost: 0.004,
        tasks: [
          {
            status_code: 20000,
            result: [
              {
                item_types: [],
                items: [
                  { type: "organic", url: "https://rival.example/a", rank_absolute: 1 },
                  { type: "organic", url: "https://client.example/a", rank_absolute: 9 },
                ],
              },
            ],
          },
        ],
      },
    });
    await run(jobName, { targetKeywords: keywords(["a"], "high") }).catch(() => undefined);
    expect(state.sendAlert).toHaveBeenCalledTimes(1);
    expect(state.sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Rank Drop: "a"', severity: "critical" }),
    );
  });

  it("serp:competitor-analysis: a completed keyword adds no ranking row of its own", async () => {
    await run("serp:competitor-analysis", { targetKeywords: keywords(["a"], "high") });
    expect(state.inserts.map((i) => i.table)).toEqual(["gapAnalyses"]);
  });

  it("serp:competitor-analysis: an LLM spend refusal buys no more evidence", async () => {
    state.extractJson.mockRejectedValue(new LlmSpendRefusedError(CLIENT, "ceiling reached"));
    await expect(
      run("serp:competitor-analysis", { targetKeywords: keywords(["a", "b"], "critical") }),
    ).rejects.toThrow(/LLM_SPEND_REFUSED/);
    expect(sentKeywords()).toEqual(["a"]);
  });

  it("links:discover-prospects: a refusal is a failed job, not 'no backlinks'", async () => {
    state.config.DEFAULT_CLIENT_WEEKLY_CEILING = 0.02;
    state.competitors = [{ domain: "rival.example" }, { domain: "other.example" }];
    await expect(run("links:discover-prospects")).rejects.toBeInstanceOf(UnrecoverableError);
    expect(state.post).not.toHaveBeenCalled();
  });

  it("serp:discoverability-rank-monitor: reserved, capped, and stopped by a refusal", async () => {
    await run("serp:discoverability-rank-monitor", { targetKeywords: keywords(["a", "b", "c"]) });
    expect(sentKeywords()).toEqual(["a", "b"]);
    expect(spend("serp:discoverability-rank-monitor").calls).toBe(2);
    expect(state.warn).toHaveBeenCalledWith(
      expect.objectContaining({ setting: "DISCOVERABILITY_MAX_KEYWORDS", dropped: ["c"] }),
      expect.any(String),
    );
    state.config.DEFAULT_CLIENT_WEEKLY_CEILING = 0.009;
    await expect(
      run("serp:discoverability-rank-monitor", { targetKeywords: keywords(["a"]) }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(sentKeywords()).toEqual(["a", "b"]);
  });

  it("an ordinary provider failure still skips one keyword and goes on", async () => {
    state.post.mockResolvedValueOnce({ data: { status_code: 50000, status_message: "internal" } });
    await run("serp:check-rankings", { targetKeywords: keywords(["a", "b"]) });
    expect(sentKeywords()).toEqual(["a", "b"]);
  });
});

describe("keyword cap per scheduled run", () => {
  it("puts critical and high first and names what it dropped", async () => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 2;
    await run("serp:check-rankings", {
      targetKeywords: [
        ...keywords(["m1", "m2"], "medium"),
        ...keywords(["l1"], "low"),
        ...keywords(["c1"], "critical"),
      ],
    });
    expect(sentKeywords()).toEqual(["c1", "m1"]);
    expect(state.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        jobName: "serp:check-rankings",
        setting: "SERP_MAX_KEYWORDS_PER_RUN",
        max: 2,
        total: 4,
        dropped: ["m2", "l1"],
      }),
      expect.any(String),
    );
  });

  /** Record what a run checked, as the job's own rows would. */
  const recordRun = (table: string, day: number) => {
    const seen = new Map((state.lastChecked[table] ?? []).map((r) => [r.keyword, r]));
    for (const keyword of sentKeywords()) {
      if (keyword) seen.set(keyword, { keyword, at: new Date(Date.UTC(2026, 11, day)) });
    }
    state.lastChecked[table] = [...seen.values()];
  };

  it.each([
    ["serp:check-rankings", "serpRankings", "medium"],
    ["serp:competitor-analysis", "gapAnalyses", "high"],
  ])("%s rotates: successive runs reach every keyword", async (jobName, table, priority) => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 2;
    const targetKeywords = keywords(["k1", "k2", "k3", "k4", "k5"], priority);
    const runs: unknown[] = [];
    for (const day of [1, 2, 3]) {
      state.post.mockClear();
      await run(jobName, { targetKeywords });
      runs.push(sentKeywords());
      recordRun(table, day);
    }
    expect(runs).toEqual([
      ["k1", "k2"],
      ["k3", "k4"],
      ["k5", "k1"],
    ]);
  });

  it("still reaches the others when critical and high alone fill the run", async () => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 3;
    const targetKeywords = [
      ...keywords(["m1", "m2"], "medium"),
      ...keywords(["c1", "c2", "c3", "c4"], "critical"),
    ];
    await run("serp:check-rankings", { targetKeywords });
    expect(sentKeywords()).toEqual(["c1", "c2", "m1"]);
    recordRun("serpRankings", 1);
    state.post.mockClear();
    await run("serp:check-rankings", { targetKeywords });
    expect(sentKeywords()).toEqual(["c3", "c4", "m2"]);
  });

  it("says nothing and drops nothing at or under the cap", async () => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 2;
    await run("serp:check-rankings", { targetKeywords: keywords(["a", "b"]) });
    expect(sentKeywords()).toEqual(["a", "b"]);
    expect(state.warn).not.toHaveBeenCalled();
  });
});

describe("competitor analysis for a client with no critical or high keyword", () => {
  it("analyses the first keywords in existing order and stores their gaps", async () => {
    await run("serp:competitor-analysis", {
      targetKeywords: keywords(["k1", "k2", "k3", "k4", "k5"]),
    });
    expect(UNRANKED_COMPETITOR_KEYWORDS).toBe(3);
    expect(sentKeywords()).toEqual(["k1", "k2", "k3"]);
    const gaps = state.inserts.filter((i) => i.table === "gapAnalyses");
    expect(gaps.map((g) => g.values.keyword)).toEqual(["k1", "k2", "k3"]);
  });

  it("leaves a client with ranked keywords on exactly those", () => {
    const list = [
      ...keywords(["m1"], "medium"),
      ...keywords(["h1", "h2", "h3"], "high"),
      ...keywords(["c1"], "critical"),
    ] as TargetKeyword[];
    expect(competitorAnalysisKeywords(list).map((k) => k.keyword)).toEqual([
      "h1",
      "h2",
      "h3",
      "c1",
    ]);
    expect(competitorAnalysisKeywords([])).toEqual([]);
  });
});
