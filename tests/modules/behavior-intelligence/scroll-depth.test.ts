/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { withProps } from "../../support/with-props.js";

const state = vi.hoisted(() => ({
  rows: [] as unknown[],
  inserted: [] as Array<Record<string, unknown>>,
  prompts: [] as string[],
  queryResults: [] as unknown[][],
}));

const CLIENT = vi.hoisted(() => ({
  id: "c-1",
  domain: "site.example",
  posthogProjectId: "7",
  posthogApiKey: "fixture project key",
}));

vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/config.js", () => ({
  getConfig: () => ({
    POSTHOG_API_URL: "http://posthog.test",
    POSTHOG_PERSONAL_API_KEY: "fixture query key",
  }),
}));
vi.mock("../../../src/core/database/index.js", async () => {
  const base = await import("../../../src/core/database/schema.js");
  const ext = await import("../../../src/core/database/schema-extensions.js");
  const result = () => {
    const chain = {
      where: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(state.rows),
      // biome-ignore lint/suspicious/noThenProperty: the drizzle query builder is itself thenable
      then: (ok: (rows: unknown[]) => unknown) => Promise.resolve(state.rows).then(ok),
    };
    return chain;
  };
  const insert = () => ({
    values: (value: Record<string, unknown>) => {
      state.inserted.push(value);
      return withProps(Promise.resolve(), { onConflictDoUpdate: async () => {} });
    },
  });
  return {
    schema: { ...base, ...ext },
    getDb: () => ({
      select: () => ({
        from: (table: unknown) =>
          table === base.clients ? { where: () => ({ limit: async () => [CLIENT] }) } : result(),
      }),
      transaction: async (work: (tx: unknown) => Promise<void>) => work({ insert }),
      insert,
    }),
  };
});
vi.mock("../../../src/llm/module-calls.js", () => ({
  extractJson: vi.fn(),
  generateText: vi.fn(async (_task: string, _system: string, prompt: string) => {
    state.prompts.push(prompt);
    return "report";
  }),
}));
vi.mock("../../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert: vi.fn() }),
}));
vi.mock("axios", () => ({
  default: {
    post: vi.fn(async () => ({ data: { results: state.queryResults.shift() ?? [] } })),
  },
}));

import { registerBehaviorHandlers } from "../../../src/modules/behavior-intelligence/index.js";
import { detectBehaviorIssues } from "../../../src/modules/behavior-intelligence/recommendations.js";

const engagement = (pagePath: string, avgScrollDepth: number | null, avgTimeOnPage = 200) => ({
  measuredOn: "2026-12-19",
  period: "2026-12-19",
  sessions: null,
  exits: null,
  exitsAfterAction: null,
  ctaClicks: null,
  formAttempts: null,
  landings: null,
  pagePath,
  avgScrollDepth,
  avgTimeOnPage,
  bounceRate: null,
  exitRate: null,
  uniqueVisitors: 20,
  totalPageviews: 40,
  computedAt: new Date("2026-12-20T05:00:00Z"),
});

const handlers = new Map<string, (job: unknown) => Promise<void>>();
registerBehaviorHandlers({
  registerHandler: (name: string, handler: (job: unknown) => Promise<void>) =>
    handlers.set(name, handler),
} as never);
const run = (name: string) =>
  handlers.get(name)?.({ data: { clientId: "c-1", clientDomain: "site.example" } });

beforeEach(() => {
  state.rows = [];
  state.inserted = [];
  state.prompts = [];
  state.queryResults = [];
});

describe("scroll depth is stored as a percent and judged as a fraction", () => {
  it("flags a page read to 15% and states 15%, not 1500%", async () => {
    state.rows = [engagement("/shallow", 15), engagement("/deep", 72)];
    const issues = await detectBehaviorIssues("c-1");
    expect(issues).toEqual([
      expect.objectContaining({
        pagePath: "/shallow",
        metric: "scroll_depth",
        currentValue: 0.15,
        benchmarkValue: 0.65,
        description: "Avg scroll depth is 15% (benchmark: 65%)",
      }),
    ]);
  });

  it("reports nothing for a page with no scroll measurement", async () => {
    state.rows = [engagement("/unmeasured", null)];
    expect(await detectBehaviorIssues("c-1")).toEqual([]);
  });

  it("ranks measured pages only: an unmeasured scroll is not half a page", async () => {
    // 100s at 90% (score 90) outranks 200s at 20% (score 40). A page whose scroll was
    // never measured once got an assumed 50% and could outrank a measured one.
    state.rows = [
      engagement("/another", 0, 200),
      engagement("/skimmed", 20, 200),
      engagement("/unmeasured", null, 150),
      engagement("/read", 90, 100),
    ];
    await run("behavior:generate-insights");
    const top = state.prompts[0]?.split("DEAD ENDS")[0] ?? "";
    expect(top.match(/^\/\w+/gm)).toEqual(["/read", "/skimmed", "/another"]);
    expect(top).toContain("/read: 100s average length of the visits that included it, 90% scroll");
  });

  it("stores PostHog's percent unchanged and null when no scroll event was captured", async () => {
    state.queryResults = [
      [
        ["/a", 10, 8, 47.5],
        ["/b", 9, 7, null],
      ],
    ];
    await run("behavior:pull-engagement");
    expect(
      state.inserted
        .filter((r) => "pagePath" in r)
        .slice(0, 2)
        .map((r) => [r.pagePath, r.avgScrollDepth]),
    ).toEqual([
      ["/a", 47.5],
      ["/b", null],
    ]);
  });
});
