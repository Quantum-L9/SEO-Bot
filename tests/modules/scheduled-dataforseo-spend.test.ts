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
import { withProps } from "../support/with-props.js";

const state = vi.hoisted(() => ({
  dir: "",
  config: {
    DATAFORSEO_LOGIN: "login",
    DATAFORSEO_PASSWORD: "pass",
    DATAFORSEO_TIMEOUT_MS: 90_000,
    SERP_MAX_KEYWORDS_PER_RUN: 100,
    SERP_UNRANKED_COMPETITOR_KEYWORDS: 0,
    SERP_MAPS_KEYWORDS_PER_RUN: 0,
    DISCOVERABILITY_MAX_KEYWORDS: 2,
    DEFAULT_CLIENT_MONTHLY_BUDGET: 200,
    DEFAULT_CLIENT_WEEKLY_CEILING: 100,
    GLOBAL_MONTHLY_HARD_CEILING: 2000,
    DAILY_SPEND_CAP: undefined as number | undefined,
  },
  post: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  sendAlert: vi.fn(),
  previousRanking: [] as Array<{ position: number }>,
  extractJson: vi.fn(),
  inserts: [] as Array<{ table: string; values: Record<string, unknown> }>,
  competitors: [] as Array<{ domain: string }>,
  /** The `job_executions` rows the jobs keep their attempts in. */
  attempts: [] as Array<Record<string, unknown>>,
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
  createModuleLogger: () => ({
    info: state.info,
    warn: state.warn,
    error: vi.fn(),
    debug: vi.fn(),
  }),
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
  monitoringTargetFromClient: () => ({
    productionOrigin: "https://client.example",
    hostAliases: [],
  }),
  siteSpecFromClient: () => ({ pages: [{ path: "/metal-roofing", indexable: true }] }),
}));
vi.mock("../../src/core/database/index.js", () => {
  const rows = (result: unknown[]) => {
    const p = Promise.resolve(result) as Promise<unknown> & Record<string, () => unknown>;
    for (const m of ["from", "where", "orderBy", "limit", "groupBy"]) p[m] = () => p;
    return p;
  };
  const table = (name: string) =>
    new Proxy({}, { get: (_t, column) => (column === "__table" ? name : {}) });
  return {
    getDb: () => ({
      // Only the attempts query names its columns.
      select: (columns?: object) =>
        rows(
          columns && "domain" in columns
            ? state.competitors
            : columns
              ? state.attempts.slice(-1)
              : // Discovery's own reads: no prospect is stored yet.
                state.previousRanking,
        ),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            withProps(state.attempts[0] ?? {}, values);
          },
        }),
      }),
      selectDistinct: () => rows(state.competitors),
      insert: (t: { __table: string }) => ({
        values: async (values: Record<string, unknown>) => {
          if (t.__table === "jobExecutions") state.attempts.push({ id: "row-1", ...values });
          else state.inserts.push({ table: t.__table, values });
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
  state.attempts = [];
  state.info.mockReset();
  state.config.SERP_UNRANKED_COMPETITOR_KEYWORDS = 0;
  state.config.SERP_MAPS_KEYWORDS_PER_RUN = 0;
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

  it("links:discover-prospects: priced at its row limit, on the 0-100 scale, one row per site", async () => {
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
        mode: "one_per_domain",
        rank_scale: "one_hundred",
        limit: 50,
        order_by: ["rank,desc"],
        filters: ["dofollow", "=", true],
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
    const targetKeywords = keywords(["a"], "high");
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
        table: "localVisibility",
        values: expect.objectContaining({ surface: "local_pack", outcome: "not_shown" }),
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
        checked: 2,
        total: 4,
        dropped: ["m2", "l1"],
      }),
      expect.any(String),
    );
  });

  /** Run the job on successive days; returns the keywords each run asked for. */
  async function runDaily(jobName: string, targetKeywords: unknown[], days: number) {
    vi.useFakeTimers({ toFake: ["Date"] });
    const runs: unknown[] = [];
    for (let day = 1; day <= days; day++) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, day)));
      state.post.mockClear();
      await run(jobName, { targetKeywords }).catch(() => undefined);
      runs.push(sentKeywords());
    }
    vi.useRealTimers();
    return runs;
  }

  it.each([
    ["serp:check-rankings", "medium"],
    ["serp:competitor-analysis", "high"],
  ])("%s rotates: successive runs reach every keyword", async (jobName, priority) => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 2;
    const list = keywords(["k1", "k2", "k3", "k4", "k5"], priority);
    expect(await runDaily(jobName, list, 3)).toEqual([
      ["k1", "k2"],
      ["k3", "k4"],
      ["k5", "k1"],
    ]);
    // One row, replaced on each run.
    expect(state.attempts).toHaveLength(1);
    expect(state.attempts[0]).toMatchObject({ jobName: `${jobName}:keyword-attempts` });
  });

  it.each([
    ["have no competitors", { status_code: 20000, result: [{ items: [] }] }],
    ["fail", { status_code: 40501, status_message: "Invalid Field.", result: null }],
  ])("keywords that %s do not hold the front of the line", async (_label, badTask) => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 2;
    const respond = state.post.getMockImplementation();
    state.post.mockImplementation(async (url: string, body: Array<{ keyword?: string }>) =>
      body[0]?.keyword?.startsWith("bad")
        ? { data: { status_code: 20000, cost: 0.004, tasks: [badTask] } }
        : respond?.(url, body),
    );
    const list = keywords(["bad1", "bad2", "k3", "k4"], "high");
    expect(await runDaily("serp:competitor-analysis", list, 3)).toEqual([
      ["bad1", "bad2"],
      ["k3", "k4"],
      ["bad1", "bad2"],
    ]);
  });

  it("does not count the keyword a budget refusal hit as attempted", async () => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 2;
    state.config.DEFAULT_CLIENT_WEEKLY_CEILING = 0.005;
    await expect(
      run("serp:check-rankings", { targetKeywords: keywords(["k1", "k2", "k3"]) }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    const stored = state.attempts[0]?.metadata as { lastAttempt: Record<string, string> };
    expect(Object.keys(stored.lastAttempt)).toEqual(["k1"]);
  });

  it("still reaches the others when critical and high alone fill the run", async () => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 3;
    const list = [
      ...keywords(["m1", "m2"], "medium"),
      ...keywords(["c1", "c2", "c3", "c4"], "critical"),
    ];
    expect(await runDaily("serp:check-rankings", list, 2)).toEqual([
      ["c1", "c2", "m1"],
      ["c3", "c4", "m2"],
    ]);
  });

  it("says nothing and drops nothing at or under the cap", async () => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 2;
    await run("serp:check-rankings", { targetKeywords: keywords(["a", "b"]) });
    expect(sentKeywords()).toEqual(["a", "b"]);
    expect(state.warn).not.toHaveBeenCalled();
  });
});

describe("search market of a scheduled check", () => {
  const geography = (over: Record<string, unknown>) => ({
    schema: "l9.client-geography/v1",
    countries: ["US"],
    states_served: [],
    service_areas: [],
    physical_locations: [],
    source_refs: [],
    ...over,
  });
  const nineStates = geography({
    service_area_model: "state_based",
    primary_state: "TN",
    states_served: ["TN", "KY", "VA", "NC", "GA", "AL", "MS", "AR", "MO"],
  });
  const sent = () =>
    state.post.mock.calls
      .filter(([url]) => String(url).endsWith(ORGANIC))
      .map(([, body]) => (body as Array<{ keyword: string; location_name: string }>)[0])
      .map((task) => `${task?.keyword} @ ${task?.location_name.split(",")[0]}`);

  it("sends the client's city, and stores the market beside the position", async () => {
    await run("serp:check-rankings", {
      targetKeywords: keywords(["roof repair"]),
      geography: geography({
        service_area_model: "local",
        primary_city: { city: "Charlotte", state: "NC" },
      }),
    });
    const location = "Charlotte,North Carolina,United States";
    expect(state.post.mock.calls[0]?.[1]).toMatchObject([
      { location_name: location, language_name: "English", device: "desktop" },
    ]);
    const market = {
      marketKey: "charlotte,north carolina,united states|english|desktop",
      locationName: location,
    };
    const stored = (table: string) => state.inserts.find((i) => i.table === table)?.values;
    expect(stored("serpRankings")).toMatchObject({ ...market, primaryMarket: true });
    expect(stored("competitorSnapshots")).toMatchObject({
      ...market,
      competitorDomain: "rival.example",
    });
  });

  it("competitor analysis asks in the primary market only, and its gap names it", async () => {
    await run("serp:competitor-analysis", {
      targetKeywords: keywords(["k1", "k2"], "high"),
      geography: nineStates,
    });
    expect(sent()).toEqual(["k1 @ Tennessee", "k2 @ Tennessee"]);
    const gaps = state.inserts.filter((i) => i.table === "gapAnalyses");
    expect(gaps.map((g) => g.values.locationName)).toEqual(
      Array(2).fill("Tennessee,United States"),
    );
  });

  it("adds no paid call for nine states, and still reaches every keyword in each", async () => {
    const targetKeywords = keywords(["k1", "k2", "k3", "k4"]);
    const seen = new Set<string>();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let day = 1; day <= 32; day++) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, day)));
      state.post.mockClear();
      await run("serp:check-rankings", { targetKeywords, geography: nineStates });
      expect(sent()).toHaveLength(targetKeywords.length);
      for (const pair of sent()) seen.add(pair);
    }
    vi.useRealTimers();
    expect(seen.size).toBe(targetKeywords.length * 9);
    const others = state.inserts.filter(
      (i) => i.table === "serpRankings" && i.values.primaryMarket === false,
    );
    expect(others).toHaveLength(32);
  });

  it("measures every declared state for a client with one keyword, still one call a day", async () => {
    const days: string[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let day = 1; day <= 32; day++) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, day)));
      state.post.mockClear();
      await run("serp:check-rankings", {
        targetKeywords: keywords(["k1"]),
        geography: nineStates,
      });
      expect(sent()).toHaveLength(1);
      days.push(...sent());
    }
    vi.useRealTimers();
    expect(new Set(days).size).toBe(9);
    // Three days in four stay with the primary market.
    expect(days.filter((pair) => pair === "k1 @ Tennessee")).toHaveLength(24);
  });

  it("holds the cap on keyword-market pairs", async () => {
    state.config.SERP_MAX_KEYWORDS_PER_RUN = 2;
    await run("serp:check-rankings", {
      targetKeywords: keywords(["k1", "k2", "k3"]),
      geography: nineStates,
    });
    expect(sent()).toEqual(["k1 @ Tennessee", "k1 @ Kentucky"]);
  });

  it.each(["serp:check-rankings", "serp:competitor-analysis", "serp:discoverability-rank-monitor"])(
    "%s pays nothing and fails by name when the market cannot be resolved",
    async (jobName) => {
      await expect(
        run(jobName, {
          targetKeywords: keywords(["k1"], "high"),
          geography: geography({ service_area_model: "national", countries: ["CA"] }),
        }),
      ).rejects.toThrow(/SEARCH_MARKET_UNRESOLVED: .*country CA/);
      expect(state.post).not.toHaveBeenCalled();
      expect(state.inserts).toEqual([]);
    },
  );
});

describe("local pack and Maps", () => {
  const MAPS = "/serp/google/maps/live/advanced";
  const charlotte = {
    schema: "l9.client-geography/v1",
    service_area_model: "local",
    countries: ["US"],
    states_served: ["NC"],
    primary_state: "NC",
    primary_city: { city: "Charlotte", state: "NC" },
    service_areas: [],
    physical_locations: [],
    source_refs: [],
  };
  const business = (type: string, rank_group: number, domain: string) => ({
    type,
    rank_group,
    rank_absolute: rank_group + 1,
    title: domain,
    domain,
  });
  const answer = (items: Array<{ type: string }>) => ({
    data: {
      status_code: 20000,
      cost: 0.002,
      tasks: [{ status_code: 20000, result: [{ item_types: items.map((i) => i.type), items }] }],
    },
  });
  const mapsCalls = () =>
    state.post.mock.calls
      .filter(([url]) => String(url).endsWith(MAPS))
      .map(([, body]) => (body as Array<{ keyword: string }>)[0]?.keyword);
  const seen = () => state.inserts.filter((i) => i.table === "localVisibility");
  const check = (names: string[], geography: unknown = charlotte) =>
    run("serp:check-rankings", { targetKeywords: keywords(names), geography });

  it("keeps the pack of a page already paid for apart from the organic position", async () => {
    state.post.mockImplementation(async () =>
      answer([
        business("local_pack", 1, "rival.example"),
        business("local_pack", 2, "client.example"),
      ]),
    );
    await check(["roof repair"]);
    expect(state.post).toHaveBeenCalledTimes(1);
    expect(seen().map((i) => i.values)).toEqual([
      expect.objectContaining({
        surface: "local_pack",
        outcome: "ranked",
        position: 2,
        locationName: "Charlotte,North Carolina,United States",
        primaryMarket: true,
      }),
    ]);
    const organic = state.inserts.find((i) => i.table === "serpRankings");
    expect(organic?.values.position).toBeNull();
  });

  it("buys no Maps search unless the operator turns it on", async () => {
    await check(["k1", "k2"]);
    expect(mapsCalls()).toEqual([]);
  });

  it("looks up at most the set number, in rotation, on the client's ledger", async () => {
    state.config.SERP_MAPS_KEYWORDS_PER_RUN = 1;
    state.post.mockImplementation(async (url: string) =>
      answer([business(url.endsWith(MAPS) ? "maps_search" : "organic", 1, "client.example")]),
    );
    await check(["k1", "k2"]);
    expect(mapsCalls()).toEqual(["k1"]);
    expect(seen().at(-1)?.values).toMatchObject({
      surface: "maps",
      outcome: "ranked",
      position: 1,
    });
    expect(spend("serp:check-rankings").actual_usd).toBeCloseTo(0.006, 6);
  });

  it("never buys one for a whole country", async () => {
    state.config.SERP_MAPS_KEYWORDS_PER_RUN = 5;
    await check(["k1"], { ...charlotte, service_area_model: "national" });
    expect(mapsCalls()).toEqual([]);
  });

  it("a failed Maps search records nothing and leaves the rankings job completed", async () => {
    state.config.SERP_MAPS_KEYWORDS_PER_RUN = 5;
    const page = await state.post(ORGANIC);
    state.post.mockImplementation(async (url: string) =>
      url.endsWith(MAPS)
        ? { data: { status_code: 20000, tasks: [{ status_code: 40501, result: null }] } }
        : page,
    );
    await check(["k1"]);
    expect(seen().map((i) => i.values.surface)).toEqual(["local_pack"]);
  });

  it("a refused budget stops Maps as it stops every paid call", async () => {
    state.config.SERP_MAPS_KEYWORDS_PER_RUN = 5;
    state.config.DEFAULT_CLIENT_WEEKLY_CEILING = 0.005;
    await expect(check(["k1"])).rejects.toBeInstanceOf(UnrecoverableError);
    expect(mapsCalls()).toEqual([]);
  });
});

describe("competitor analysis for a client with no critical or high keyword", () => {
  const list = keywords(["k1", "k2", "k3", "k4", "k5"]);

  it("is off by default: no paid call, and one line that names the setting", async () => {
    await run("serp:competitor-analysis", { targetKeywords: list });
    expect(state.post).not.toHaveBeenCalled();
    expect(state.extractJson).not.toHaveBeenCalled();
    const lines = state.info.mock.calls.filter(([, m]) =>
      String(m).includes("SERP_UNRANKED_COMPETITOR_KEYWORDS"),
    );
    expect(lines).toHaveLength(1);
  });

  it("opted in, analyses the first keywords in existing order", async () => {
    state.config.SERP_UNRANKED_COMPETITOR_KEYWORDS = 2;
    await run("serp:competitor-analysis", { targetKeywords: list });
    expect(sentKeywords()).toEqual(["k1", "k2"]);
    const gaps = state.inserts.filter((i) => i.table === "gapAnalyses");
    expect(gaps.map((g) => g.values.keyword)).toEqual(["k1", "k2"]);
  });

  it("leaves a client with ranked keywords on exactly those", () => {
    const ranked = [
      ...keywords(["m1"], "medium"),
      ...keywords(["h1", "h2", "h3"], "high"),
      ...keywords(["c1"], "critical"),
    ] as TargetKeyword[];
    for (const unranked of [0, 3]) {
      expect(competitorAnalysisKeywords(ranked, unranked).map((k) => k.keyword)).toEqual([
        "h1",
        "h2",
        "h3",
        "c1",
      ]);
    }
    expect(competitorAnalysisKeywords([], 3)).toEqual([]);
  });
});

describe("backlink figures that could not be read", () => {
  const SCORES = [
    { dimension: "content_depth", clientScore: 40, competitorScore: 60 },
    { dimension: "backlinks", clientScore: 0, competitorScore: 0 },
  ];
  /** Answer the backlink summary of each domain in `tasks`; everything else as usual. */
  function withBacklinks(tasks: Record<string, unknown>) {
    const respond = state.post.getMockImplementation();
    state.post.mockImplementation(async (url: string, body: Array<{ target: string }>) =>
      url.endsWith("/backlinks/summary/live")
        ? { data: { status_code: 20000, cost: 0, tasks: [tasks[body[0]?.target ?? ""]] } }
        : respond?.(url, body),
    );
    state.extractJson.mockResolvedValue(SCORES);
  }
  const denied = { status_code: 40204, status_message: "Access denied.", result: null };
  const found = { status_code: 20000, result: [{ referring_domains: 9, backlinks: 30 }] };
  const storedGaps = () =>
    state.inserts.filter((i) => i.table === "gapAnalyses").map((i) => i.values.gaps);
  const prompt = () => String(state.extractJson.mock.calls[0]?.[1]);
  const backlinkWarnings = () =>
    state.warn.mock.calls.filter(([, m]) => String(m).includes("Backlink lookups"));

  it("keeps the paid evidence, scores no backlinks, and alerts when every lookup failed", async () => {
    withBacklinks({ "client.example": denied, "rival.example": denied });
    await run("serp:competitor-analysis", { targetKeywords: keywords(["a", "b", "c"], "high") });

    expect(storedGaps()).toEqual([[SCORES[0]], [SCORES[0]], [SCORES[0]]]);
    expect(prompt()).toContain('"backlinks": null');
    expect(prompt()).toContain("never score it as zero");
    expect(backlinkWarnings()).toEqual([
      [
        expect.objectContaining({ lookups: 6, withoutData: 6, reasons: ["status 40204"] }),
        expect.any(String),
      ],
    ]);
    expect(state.sendAlert).toHaveBeenCalledTimes(1);
    expect(state.sendAlert.mock.calls[0]?.[0].message).toContain("40204");
  });

  it.each([
    ["an account refusal", { data: { status_code: 40204, status_message: "Access denied." } }],
    ["a transport failure", new Error("socket closed")],
  ])("ends the keyword on %s, so it buys no LLM call", async (_name, answer) => {
    const respond = state.post.getMockImplementation();
    state.post.mockImplementation(async (url: string, body: unknown) => {
      if (!url.endsWith("/backlinks/summary/live")) return respond?.(url, body);
      if (answer instanceof Error) throw answer;
      return answer;
    });
    state.extractJson.mockResolvedValue(SCORES);
    await run("serp:competitor-analysis", {
      targetKeywords: keywords(["a", "b"], "high"),
    }).catch(() => undefined);
    expect(state.extractJson).not.toHaveBeenCalled();
    expect(storedGaps()).toEqual([]);
  });

  it("treats a successful but empty answer as unknown, and one failed side as no comparison", async () => {
    withBacklinks({
      "client.example": { status_code: 20000, result: [{}] },
      "rival.example": found,
    });
    await run("serp:competitor-analysis", { targetKeywords: keywords(["a"], "high") });
    expect(storedGaps()).toEqual([[SCORES[0]]]);
    expect(prompt()).toContain('"referringDomains": 9');
    expect(backlinkWarnings()).toHaveLength(1);
    expect(state.sendAlert).not.toHaveBeenCalled();
  });

  it("scores backlinks when both sides were read, a real zero included", async () => {
    const zero = { status_code: 20000, result: [{ referring_domains: 0 }] };
    withBacklinks({ "client.example": zero, "rival.example": found });
    await run("serp:competitor-analysis", { targetKeywords: keywords(["a"], "high") });
    expect(storedGaps()).toEqual([SCORES]);
    expect(prompt()).toContain('"referringDomains": 0');
    expect(backlinkWarnings()).toEqual([]);
  });
});

describe("a failed SERP task", () => {
  const failOn = (keyword: string) => {
    const respond = state.post.getMockImplementation();
    const task = { status_code: 40501, status_message: "Invalid Field.", result: null };
    state.post.mockImplementation(async (url: string, body: Array<{ keyword?: string }>) =>
      body[0]?.keyword === keyword
        ? { data: { status_code: 20000, cost: 0, tasks: [task] } }
        : respond?.(url, body),
    );
  };

  it("stores no ranking and raises no drop alert", async () => {
    state.previousRanking = [{ position: 2 }];
    failOn("a");
    await run("serp:check-rankings", { targetKeywords: keywords(["a", "b"]) });
    const stored = state.inserts.filter((i) => i.table === "serpRankings");
    expect(stored.map((i) => i.values.keyword)).toEqual(["b"]);
    expect(state.sendAlert).not.toHaveBeenCalled();
  });

  it("fails the job when no keyword could be read", async () => {
    failOn("a");
    await expect(run("serp:check-rankings", { targetKeywords: keywords(["a"]) })).rejects.toThrow(
      /all 1 keywords.*40501/,
    );
  });

  it("is skipped by the rank monitor, not reported as an observation", async () => {
    failOn("a");
    await run("serp:discoverability-rank-monitor", { targetKeywords: keywords(["a", "b"]) });
    expect(state.info).toHaveBeenCalledWith(
      expect.objectContaining({ observations: 1 }),
      "Rank origin check",
    );
  });
});
