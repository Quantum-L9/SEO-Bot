/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * What the PostHog readers ask for, and what they store when PostHog says nothing.
 *
 * No PostHog runs here, so the queries are checked for what makes them right: the
 * bound host condition, session properties read off the session, and one page key.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { withProps } from "../../support/with-props.js";

type Row = Record<string, unknown>;
interface Posted {
  url: string;
  query: string;
  values: Record<string, string>;
  authorization: string;
}

const state = vi.hoisted(() => ({
  clients: [] as Row[],
  inserted: [] as Row[],
  posted: [] as Posted[],
  answers: [] as unknown[],
  config: {} as Record<string, unknown>,
}));

vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/config.js", () => ({ getConfig: () => state.config }));
vi.mock("../../../src/core/database/index.js", async (importOriginal) => {
  const { schema } = await importOriginal<typeof import("../../../src/core/database/index.js")>();
  // The first client is the one a query by id finds; a read of the whole table sees all.
  // No vitals reading is stored yet, so each one is asked for.
  const from = (table: unknown) =>
    table === schema.webVitals
      ? { where: async () => [] }
      : withProps(Promise.resolve(state.clients), {
          where: () => ({ limit: async () => state.clients.slice(0, 1) }),
        });
  return {
    schema,
    getDb: () => ({
      select: () => ({ from }),
      insert: () => ({ values: async (row: Row) => void state.inserted.push(row) }),
    }),
  };
});
vi.mock("../../../src/llm/module-calls.js", () => ({
  extractJson: vi.fn(),
  generateText: vi.fn(async () => "report"),
}));
vi.mock("../../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert: vi.fn() }),
}));
vi.mock("axios", () => {
  const post = vi.fn(
    async (
      url: string,
      body: { query: { query: string; values: Record<string, string> } },
      options: { headers: { Authorization: string } },
    ) => {
      if (url.startsWith("https://chromeuxreport.")) throw new Error("no CrUX in this test");
      const { query, values } = body.query;
      state.posted.push({ url, query, values, authorization: options.headers.Authorization });
      const answer = state.answers.shift();
      if (answer instanceof Error) throw answer;
      return { data: { results: answer ?? [] } };
    },
  );
  return {
    default: {
      post,
      get: vi.fn(async () => {
        throw new Error("no page speed in this test");
      }),
      isAxiosError: () => false,
    },
  };
});

import { registerBehaviorHandlers } from "../../../src/modules/behavior-intelligence/index.js";
import { registerVitalsHandlers } from "../../../src/modules/web-vitals/index.js";

const handlers = new Map<string, (job: unknown) => Promise<void>>();
const scheduler = {
  registerHandler: (name: string, handler: (job: unknown) => Promise<void>) =>
    handlers.set(name, handler),
} as never;
registerBehaviorHandlers(scheduler);
registerVitalsHandlers(scheduler);
const run = (name: string, clientDomain = "acme.example") =>
  handlers.get(name)?.({ data: { clientId: "c-1", clientDomain } });

const client = (overrides: Row = {}): Row => ({
  id: "c-1",
  domain: "acme.example",
  posthogProjectId: "12345",
  posthogApiKey: null,
  config: { canonicalClientId: "acme" },
  ...overrides,
});
const withAliases = (aliases: string[]) => ({
  canonicalClientId: "acme",
  discoverability: {
    site_spec: {
      schema: "l9.discoverability-site-spec/v1",
      origin: "https://acme.example",
      pages: [{ path: "/", indexable: true }],
      aliases,
    },
  },
});
const boundHosts = ({ values }: Posted) =>
  Object.keys(values)
    .filter((name) => name.startsWith("host_"))
    .map((name) => values[name]);

beforeEach(() => {
  state.clients = [client()];
  state.inserted = [];
  state.posted = [];
  state.answers = [];
  state.config = {
    POSTHOG_API_URL: "https://posthog.internal/",
    POSTHOG_PERSONAL_API_KEY: "phx_shared",
  };
});

describe("behavior:pull-engagement", () => {
  it("reads a client without a key of its own with the shared one, at the configured address", async () => {
    await run("behavior:pull-engagement");
    expect(state.posted).toHaveLength(3);
    for (const { url, authorization } of state.posted) {
      expect(url).toBe("https://posthog.internal/api/projects/12345/query/");
      expect(authorization).toBe("Bearer phx_shared");
    }
  });

  it("asks nothing without a project or a query key", async () => {
    state.clients = [client({ posthogProjectId: " " })];
    await run("behavior:pull-engagement");
    state.clients = [client()];
    state.config.POSTHOG_PERSONAL_API_KEY = "";
    await run("behavior:pull-engagement");
    expect(state.posted).toEqual([]);
  });

  it("binds the client's own hosts to every query, whole and never as SQL text", async () => {
    await run("behavior:pull-engagement");
    for (const posted of state.posted) {
      expect(posted.query).toContain("lower(properties.$host) IN ({host_0}, {host_1})");
      expect(boundHosts(posted)).toEqual(["acme.example", "www.acme.example"]);
      expect(posted.query).not.toContain("acme");
    }
  });

  it("adds declared aliases, but not one that is another client's host", async () => {
    state.clients = [
      client({
        config: withAliases(["Acme-Roofs.example", "www.rival.example", "www.acme.example"]),
      }),
      client({ id: "c-2", domain: "rival.example", config: { canonicalClientId: "rival" } }),
    ];
    await run("behavior:pull-engagement");
    for (const posted of state.posted) {
      expect(boundHosts(posted)).toEqual([
        "acme.example",
        "www.acme.example",
        "acme-roofs.example",
      ]);
    }
  });

  it("reads exit, bounce and duration off the session, not off the pageview", async () => {
    await run("behavior:pull-engagement");
    const text = state.posted.map((posted) => posted.query).join("\n");
    for (const property of [
      "session.$exit_pathname",
      "session.$entry_pathname",
      "session.$is_bounce",
      "session.$session_duration",
    ]) {
      expect(text).toContain(property);
    }
    expect(text).not.toMatch(/properties\.\$(is_exit|session_duration|session_page_count|entry_)/);
  });

  it("leaves out a session that ended or started on someone else's host", async () => {
    await run("behavior:pull-engagement");
    const [, sessions, landings] = state.posted;
    expect(sessions.query).toContain("lower(domain(any(session.$exit_current_url))) AS exit_host");
    expect(sessions.query).toContain("exit_host IN ({host_0}, {host_1})");
    expect(landings.query).toContain(
      "lower(domain(any(session.$entry_current_url))) AS landing_host",
    );
    expect(landings.query).toContain("landing_host IN ({host_0}, {host_1})");
  });

  it("stores the rates under the page key an experiment compares with", async () => {
    state.answers = [
      [
        ["/", 40, 30, 55],
        ["/services", 12, 9, null],
      ],
      [
        ["/services", 10, 3, 0.3, 84.5],
        ["/", 30, 0, 0, 20],
      ],
      [["/", 20, 0.65]],
    ];
    await run("behavior:pull-engagement");
    expect(state.inserted).toEqual([
      expect.objectContaining({
        pagePath: "/",
        exitRate: 0,
        bounceRate: 0.65,
        avgTimeOnPage: 20,
        avgScrollDepth: 55,
        totalPageviews: 40,
      }),
      expect.objectContaining({
        pagePath: "/services",
        exitRate: 0.3,
        bounceRate: null,
        avgTimeOnPage: 84.5,
      }),
    ]);
    // One trailing slash off, as normalizePageKey does: /services/ and /services are one page.
    const { values } = state.posted[0];
    const key = (path: string) =>
      path.replace(
        new RegExp(values.trailing_slash as string),
        (values.without_slash as string).replace("\\", "$"),
      );
    expect(["/services/", "/services", "/"].map(key)).toEqual(["/services", "/services", "/"]);
  });

  it.each([
    ["no session has the value", [], []],
    ["the query failed", new Error("posthog down"), new Error("posthog down")],
    ["the values are null", [["/services", 10, 0, null, null]], [["/services", 10, null]]],
  ])("stores null, never 0, when %s", async (_why, sessions, landings) => {
    state.answers = [[["/services", 12, 9, null]], sessions, landings];
    await run("behavior:pull-engagement");
    expect(state.inserted).toEqual([
      expect.objectContaining({ exitRate: null, bounceRate: null, avgTimeOnPage: null }),
    ]);
  });
});

describe("web vitals from visitors", () => {
  const vitals = () => run("vitals:check-all-sources");

  it("are filtered to the client's hosts and read with the resolved key", async () => {
    state.answers = [[["*", "mobile", "LCP", 1800, 40, [], [], []]]];
    await vitals();
    expect(state.posted).toHaveLength(1);
    expect(boundHosts(state.posted[0])).toEqual(["acme.example", "www.acme.example"]);
    expect(state.posted[0].query).toContain("lower(properties.$host) IN");
    expect(state.posted[0].authorization).toBe("Bearer phx_shared");
    expect(state.posted[0].query).toContain("event = 'web_vitals'");
    expect(state.inserted.filter((row) => row.source === "rum")).toEqual([
      expect.objectContaining({ scope: "origin", device: "mobile", percentile: 75, lcp: 1800 }),
    ]);
  });

  it.each([
    ["sent none", [], "no_data", "no_events"],
    ["could not be read", new Error("posthog down"), "failed", "unreachable"],
  ])("record no value for a host that %s, and say so", async (_why, answer, status, reason) => {
    state.answers = [answer];
    await vitals();
    expect(state.inserted.filter((row) => row.source === "rum")).toEqual([
      expect.objectContaining({ status, statusReason: reason, lcp: null, rating: "not_assessed" }),
    ]);
  });

  it("are not asked for when the client has no analytics project", async () => {
    state.clients = [client({ posthogProjectId: null })];
    await vitals();
    expect(state.posted).toEqual([]);
    expect(state.inserted.filter((row) => row.source === "rum")).toEqual([]);
  });
});
