/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * The vitals job against doubled providers: what it asks for, what it stores for
 * each kind of answer, what it does not buy twice, and when it alerts.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { withProps } from "../support/with-props.js";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  alerts: [] as Array<{ title: string; message: string; severity: string }>,
  inserts: [] as Record<string, unknown>[],
  client: {} as Record<string, unknown>,
  earlier: [] as Record<string, unknown>[],
}));

vi.mock("axios", () => ({ default: { get: state.get, post: state.post } }));
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    PAGESPEED_API_KEY: "key",
    POSTHOG_API_URL: "https://posthog.example",
    POSTHOG_PERSONAL_API_KEY: "phx",
  }),
}));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/services/notifications.js", () => ({
  getNotificationService: () => ({
    sendAlert: async (alert: (typeof state.alerts)[number]) => void state.alerts.push(alert),
  }),
}));
vi.mock("../../src/core/database/index.js", async (importOriginal) => {
  const { schema } = await importOriginal<typeof import("../../src/core/database/index.js")>();
  return {
    schema,
    getDb: () => ({
      select: () => ({
        from: (table: unknown) => ({
          where: () =>
            table === schema.clients
              ? { limit: async () => [state.client] }
              : Promise.resolve(state.earlier),
        }),
      }),
      insert: () => ({ values: async (row: Row) => void state.inserts.push(row) }),
    }),
  };
});

import { registerVitalsHandlers, releaseOf } from "../../src/modules/web-vitals/index.js";

let check: (job: unknown) => Promise<void> = async () => undefined;
registerVitalsHandlers({
  registerHandler: (name: string, handler: typeof check) => {
    if (name === "vitals:check-all-sources") check = handler;
  },
} as never);
const run = () => check({ data: { clientId: "c1", clientDomain: "client.example" } });

const HOUR = 3_600_000;
const lab = (audits: Record<string, number>) => ({
  data: {
    lighthouseResult: {
      audits: Object.fromEntries(
        Object.entries(audits).map(([id, numericValue]) => [id, { numericValue }]),
      ),
    },
  },
});
const LAB = lab({
  "largest-contentful-paint": 1500,
  "cumulative-layout-shift": 0,
  "total-blocking-time": 640,
});
const field = (metrics: Record<string, unknown>) => ({
  data: {
    record: {
      metrics: Object.fromEntries(
        Object.entries(metrics).map(([name, p75]) => [name, { percentiles: { p75 } }]),
      ),
      collectionPeriod: {
        firstDate: { year: 2026, month: 11, day: 25 },
        lastDate: { year: 2026, month: 12, day: 22 },
      },
    },
  },
});
const FIELD = field({ largest_contentful_paint: 2000, cumulative_layout_shift: "0.05" });
const httpError = (status: number) => withProps(new Error("http"), { response: { status } });
const rowsOf = (source: string) => state.inserts.filter((row) => row.source === source);

beforeEach(() => {
  state.alerts = [];
  state.inserts = [];
  state.earlier = [];
  state.client = { id: "c1", domain: "client.example", config: {} };
  state.get.mockReset().mockResolvedValue(LAB);
  state.post.mockReset().mockResolvedValue(FIELD);
});

describe("what is stored", () => {
  it("keeps lab, page and whole-site readings apart, on both devices", async () => {
    await run();
    expect(state.inserts.map((r) => [r.source, r.scope, r.device, r.percentile])).toEqual([
      ["crux", "origin", "mobile", 75],
      ["crux", "origin", "desktop", 75],
      ["crux", "page", "mobile", 75],
      ["crux", "page", "desktop", 75],
      ["psi", "page", "mobile", null],
      ["psi", "page", "desktop", null],
    ]);
    const asked = state.post.mock.calls.map(([, body]) => body);
    expect(asked[0]).toMatchObject({ origin: "https://client.example", formFactor: "PHONE" });
    expect(asked[3]).toMatchObject({ url: "https://client.example", formFactor: "DESKTOP" });
  });

  it("stores a lab run's blocking time as TBT, never as INP, and keeps a CLS of zero", async () => {
    await run();
    expect(rowsOf("psi")[0]).toMatchObject({
      lcp: 1500,
      cls: 0,
      tbt: 640,
      inp: null,
      rating: "good",
      status: "measured",
    });
  });

  it("stores a CrUX CLS sent as text, and the days it covers", async () => {
    await run();
    expect(rowsOf("crux")[0]).toMatchObject({
      cls: 0.05,
      windowStart: new Date("2026-11-25T00:00:00Z"),
      windowEnd: new Date("2026-12-23T00:00:00Z"),
    });
  });

  it.each([
    ["a provider that has no data", httpError(404), "no_data", "too_few_visits"],
    ["a provider that failed", httpError(500), "failed", "http_500"],
    [
      "a provider that did not answer",
      withProps(new Error("t"), { code: "ECONNABORTED" }),
      "failed",
      "timeout",
    ],
  ])("tells %s from a value", async (_name, error, status, statusReason) => {
    state.post.mockRejectedValue(error);
    await run();
    expect(rowsOf("crux")[0]).toMatchObject({
      status,
      statusReason,
      rating: "not_assessed",
      lcp: null,
      cls: null,
    });
  });

  it("calls a page Lighthouse could not load failed, not fast", async () => {
    state.get.mockResolvedValue({
      data: { lighthouseResult: { runtimeError: { code: "NO_FCP" }, audits: {} } },
    });
    await run();
    expect(rowsOf("psi")[0]).toMatchObject({ status: "failed", rating: "not_assessed" });
  });

  it("has no Search Console reading, because there is no such API", async () => {
    await run();
    expect(rowsOf("search_console")).toEqual([]);
  });
});

describe("the release a reading is of", () => {
  const config = (readyAt: string, extra = {}) => ({
    last_production_release: { contractId: "rel-2", readyAt, routes: [], ...extra },
  });
  const now = new Date("2026-12-24T12:00:00Z");
  const window = (start: string) => ({ source: "rum" as const, windowStart: new Date(start) });
  const labRun = { source: "psi" as const, windowStart: null };

  it("is the live one for a lab run", () => {
    expect(releaseOf(labRun, config("2026-12-24T11:00:00Z"), now)).toBe("rel-2");
  });
  it("is named for field data only when the whole window is after it", () => {
    const released = config("2026-12-10T00:00:00Z");
    expect(releaseOf(window("2026-12-17T00:00:00Z"), released, now)).toBe("rel-2");
    expect(releaseOf(window("2026-12-09T00:00:00Z"), released, now)).toBeNull();
  });
  it("is unknown without a release, after a withdrawal, and before it is live", () => {
    expect(releaseOf(labRun, {}, now)).toBeNull();
    expect(releaseOf(labRun, config("2026-12-01T00:00:00Z", { withdrawn: true }), now)).toBeNull();
    expect(releaseOf(labRun, config("2026-12-25T00:00:00Z"), now)).toBeNull();
  });
});

describe("provider calls", () => {
  const earlier = async (ageMs: number, over: Row = {}) => {
    await run();
    state.earlier = state.inserts.map((row) => ({
      ...row,
      measuredAt: new Date(Date.now() - ageMs),
      ...over,
    }));
    state.inserts = [];
    state.alerts = [];
    state.get.mockClear();
    state.post.mockClear();
  };

  it("are not repeated while the last answer is fresh", async () => {
    await earlier(6 * HOUR);
    await run();
    expect(state.get).not.toHaveBeenCalled();
    expect(state.post).not.toHaveBeenCalled();
  });

  it.each([
    ["an answer is a day old", 24 * HOUR, {}, {}],
    ["the last attempt failed", 6 * HOUR, { status: "failed" }, {}],
    [
      "a release went live since",
      6 * HOUR,
      {},
      {
        last_production_release: {
          contractId: "rel-3",
          readyAt: new Date(Date.now() - HOUR).toISOString(),
          routes: [],
        },
      },
    ],
  ])("are made again when %s", async (_name, age, row, config) => {
    await earlier(age, row);
    state.client = { ...state.client, config };
    await run();
    expect(state.get).toHaveBeenCalledTimes(2);
    expect(state.post).toHaveBeenCalledTimes(4);
  });
});

describe("alerts", () => {
  const SLOW = field({ largest_contentful_paint: 6000, cumulative_layout_shift: 0.01 });

  it("say once that visitors have a poor metric, naming page, device and source", async () => {
    state.post.mockResolvedValue(SLOW);
    state.get.mockResolvedValue(lab({ "largest-contentful-paint": 3000 }));
    await run();
    expect(state.alerts).toHaveLength(1);
    expect(state.alerts[0]).toMatchObject({ severity: "critical" });
    expect(state.alerts[0]?.message).toContain("whole site (mobile): lcp 6000 (crux)");

    state.earlier = state.inserts.map((row) => ({
      ...row,
      measuredAt: new Date(Date.now() - 24 * HOUR),
    }));
    state.alerts = [];
    await run();
    expect(state.alerts).toEqual([]);
  });

  it("report a disagreement on the same page once, and none across devices", async () => {
    state.post.mockImplementation(async (_url: string, body: { formFactor: string }) =>
      body.formFactor === "PHONE" ? SLOW : FIELD,
    );
    await run();
    const split = state.alerts.filter((a) => a.title.includes("disagree"));
    expect(split).toHaveLength(1);
    expect(split[0]?.message).toBe(
      "https://client.example (mobile): lcp is good in psi (1500) and poor in crux (6000)",
    );
  });

  it("stay silent when every provider failed", async () => {
    state.post.mockRejectedValue(httpError(500));
    state.get.mockRejectedValue(httpError(500));
    await run();
    expect(state.alerts).toEqual([]);
  });
});
