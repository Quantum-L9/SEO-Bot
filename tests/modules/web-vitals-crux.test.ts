/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * CrUX returns the CLS p75 as a decimal string and the timing metrics as
 * numbers. Both must be stored; anything that is not a finite number is null.
 * axios is a double: nothing is fetched.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  post: vi.fn(),
  inserts: [] as Array<Record<string, unknown>>,
}));

vi.mock("axios", () => ({ default: { get: vi.fn(async () => ({ data: {} })), post: state.post } }));
vi.mock("../../src/core/config.js", () => ({ getConfig: () => ({ PAGESPEED_API_KEY: "key" }) }));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert: vi.fn() }),
}));
vi.mock("../../src/core/database/index.js", () => {
  const none = () => {
    const p = Promise.resolve([]) as Promise<unknown> & Record<string, () => unknown>;
    for (const m of ["from", "where", "orderBy", "limit"]) p[m] = () => p;
    return p;
  };
  return {
    getDb: () => ({
      select: none,
      insert: () => ({
        values: async (values: Record<string, unknown>) => {
          state.inserts.push(values);
        },
      }),
    }),
    schema: { clients: {}, webVitals: {} },
  };
});

import { registerVitalsHandlers } from "../../src/modules/web-vitals/index.js";

let check: (job: unknown) => Promise<void> = async () => undefined;
registerVitalsHandlers({
  registerHandler: (name: string, handler: typeof check) => {
    if (name === "vitals:check-all-sources") check = handler;
  },
} as never);

async function storedMobileCrux(cls: unknown, lcp: unknown = 2000) {
  state.post.mockResolvedValue({
    data: {
      record: {
        metrics: {
          largest_contentful_paint: { percentiles: { p75: lcp } },
          cumulative_layout_shift: { percentiles: { p75: cls } },
        },
      },
    },
  });
  await check({ data: { clientId: "c1", clientDomain: "client.example" } });
  return state.inserts.find((row) => row.source === "crux" && row.device === "mobile");
}

beforeEach(() => {
  state.inserts = [];
  state.post.mockReset();
});

describe("CrUX p75 values", () => {
  it("stores and rates a CLS returned as a string", async () => {
    expect(await storedMobileCrux("0.30")).toMatchObject({ cls: 0.3, lcp: 2000, rating: "poor" });
  });

  it("stores a CLS of zero as zero, not as missing", async () => {
    expect(await storedMobileCrux("0.00")).toMatchObject({ cls: 0 });
  });

  it.each(["", "  ", "n/a", "NaN", "Infinity", Number.NaN, null, undefined, {}, [0.1]])(
    "treats %j as no reading",
    async (value) => {
      expect(await storedMobileCrux(value)).toMatchObject({ cls: null, lcp: 2000 });
    },
  );
});
