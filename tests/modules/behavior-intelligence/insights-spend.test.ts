/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * The weekly behavior report is a paid LLM call. Reading a client's PostHog data
 * with the shared key is free, and must not start buying that report for it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { withProps } from "../../support/with-props.js";

const state = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  client: {} as Record<string, unknown>,
  engagement: [] as Record<string, unknown>[],
  llmCalls: 0,
  info: vi.fn(),
}));

vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: state.info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/config.js", () => ({ getConfig: () => state.config }));
vi.mock("../../../src/core/database/index.js", async (importOriginal) => {
  const { schema } = await importOriginal<typeof import("../../../src/core/database/index.js")>();
  // Every earlier day was read, so a pull reads yesterday alone.
  const covered = Array.from({ length: 8 }, (_, back) => ({
    metadata: {
      kind: "engagement_coverage",
      measuredOn: new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10),
      readAt: "x",
      pages: 0,
      truncated: false,
    },
  }));
  const rowsOf = (table: unknown) =>
    table === schema.clients
      ? [state.client]
      : table === schema.jobExecutions
        ? covered
        : state.engagement;
  const insert = () => ({
    values: (row: Record<string, unknown>) => {
      if ("pagePath" in row) state.engagement.push(row);
      return withProps(Promise.resolve(), { onConflictDoUpdate: async () => {} });
    },
  });
  return {
    schema,
    getDb: () => ({
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () => rowsOf(table),
            orderBy: async () => rowsOf(table),
          }),
        }),
      }),
      insert,
      transaction: async (work: (tx: unknown) => Promise<void>) => work({ insert }),
    }),
  };
});
vi.mock("../../../src/llm/module-calls.js", () => ({
  extractJson: vi.fn(),
  generateText: async () => {
    state.llmCalls += 1;
    return "report";
  },
}));
vi.mock("../../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert: vi.fn() }),
}));
vi.mock("axios", () => ({
  default: {
    post: async () => ({
      data: { results: ["/", "/a", "/b"].map((page) => [page, 9, 5, 50]) },
    }),
  },
}));

import { withPaidCallsSwitch } from "../../../src/core/paid-calls.js";
import { registerBehaviorHandlers } from "../../../src/modules/behavior-intelligence/index.js";

const SETTING = "BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED";
const handlers = new Map<string, (job: unknown) => Promise<void>>();
registerBehaviorHandlers(
  withPaidCallsSwitch({
    registerHandler: (name: string, handler: (job: unknown) => Promise<void>) =>
      handlers.set(name, handler),
  } as never),
);
/** The free pull, then the paid report on what it stored. */
async function week(): Promise<void> {
  for (const name of ["behavior:pull-engagement", "behavior:generate-insights"]) {
    await handlers.get(name)?.({ data: { clientId: "c-1", clientDomain: "acme.example" } });
  }
}
const namesSetting = () =>
  state.info.mock.calls.filter(([, message]) => String(message).includes(SETTING)).length;

beforeEach(() => {
  state.config = {
    POSTHOG_API_URL: "https://posthog.internal",
    POSTHOG_PERSONAL_API_KEY: "phx_shared",
    [SETTING]: false,
  };
  state.client = {
    id: "c-1",
    domain: "acme.example",
    config: {},
    posthogProjectId: "777",
    posthogApiKey: null,
  };
  state.engagement = [];
  state.llmCalls = 0;
  state.info.mockClear();
});

describe("behavior:generate-insights", () => {
  it.each([null, "", "  "])("buys nothing for a client whose own key is %j", async (key) => {
    state.client.posthogApiKey = key;
    await week();
    expect(state.engagement).toHaveLength(3);
    expect(state.llmCalls).toBe(0);
    expect(namesSetting()).toBe(1);
  });

  it.each(["phc_own", "phx_own"])("still runs for a client with its own key", async (key) => {
    state.client.posthogApiKey = key;
    await week();
    expect(state.llmCalls).toBe(1);
    expect(namesSetting()).toBe(0);
  });

  it("buys nothing when a release, not an operator, filled in the project id", async () => {
    state.client.posthogApiKey = "phc_own";
    state.client.config = { posthog_project_from_handoff: true };
    await week();
    expect(state.engagement).toHaveLength(3);
    expect(state.llmCalls).toBe(0);
    expect(namesSetting()).toBe(1);
  });

  it("runs for the others once the setting is on", async () => {
    state.config[SETTING] = true;
    await week();
    expect(state.llmCalls).toBe(1);
  });

  it("is still stopped by DAILY_SPEND_CAP=0, whatever the setting and the key say", async () => {
    state.config = { ...state.config, [SETTING]: true, DAILY_SPEND_CAP: 0 };
    state.client.posthogApiKey = "phc_own";
    await week();
    expect(state.engagement).toHaveLength(3);
    expect(state.llmCalls).toBe(0);
  });
});
