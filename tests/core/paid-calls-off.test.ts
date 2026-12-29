/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

/**
 * DAILY_SPEND_CAP=0 turns paid provider calls off. Every scheduled job that can
 * reach a paid provider runs here through its real handler, client, LLM port and
 * ledger; axios and fetch are doubles that record the host. With no cap each job
 * dispatches (the control); with 0 none does, by the job skip and, separately, by
 * the transports themselves.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  dir: "",
  config: {} as Record<string, unknown>,
  hosts: [] as string[],
  reply: "{}",
  rows: [] as Array<Record<string, unknown>>,
  competitors: [] as Array<{ domain: string }>,
  info: vi.fn(),
  sendAlert: vi.fn(),
}));

vi.mock("axios", () => {
  const answer = async (url: string, body?: unknown) => {
    const host = new URL(url).hostname;
    state.hosts.push(host);
    if (host === "api.hunter.io") return { data: { data: { emails: [] } } };
    if (host === "api.perplexity.ai") return { data: { status: "completed", output: [] } };
    // The client has no link from the site a competitor has one from.
    const own = (body as Array<{ target?: string }> | undefined)?.[0]?.target === "client.example";
    const items =
      own && url.includes("/backlinks/backlinks/")
        ? []
        : [
            {
              type: "organic",
              url: "https://rival.example/a",
              rank_absolute: 1,
              url_from: "https://prospect.example/resources/x",
              domain_from: "prospect.example",
              domain_from_rank: 40,
              page_from_title: "Metal roofing sources",
            },
          ];
    return {
      data: {
        status_code: 20000,
        cost: 0.001,
        tasks: [{ status_code: 20000, result: [{ items, referring_domains: 3 }] }],
      },
    };
  };
  return {
    default: {
      get: vi.fn(answer),
      post: vi.fn(answer),
      isAxiosError: (e: unknown) => typeof e === "object" && e !== null && "isAxiosError" in e,
    },
  };
});
vi.mock("../../src/core/config.js", () => ({ getConfig: () => state.config }));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: state.info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/services/memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/memory.js")>()),
  hydrateSeoContext: async () => "",
}));
vi.mock("../../src/intelligence/earlier-failures.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/intelligence/earlier-failures.js")>()),
  loadEarlierFailures: async () => [],
}));
vi.mock("../../src/services/notifications.js", () => ({
  getNotificationService: () => ({
    sendAlert: state.sendAlert,
    sendWeeklyReport: vi.fn(async () => undefined),
  }),
}));
vi.mock("../../src/build-intelligence/spend-ledger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/build-intelligence/spend-ledger.js")>()),
  defaultSpendLedgerDir: () => state.dir,
}));
vi.mock("../../src/core/database/index.js", () => {
  const chain = (result: () => unknown): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop) {
        if (prop === "then") {
          return (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
            Promise.resolve(result()).then(resolve, reject);
        }
        return () => chain(result);
      },
    });
  const table = new Proxy({}, { get: (_t, column) => ({ name: String(column) }) });
  const db = {
    // Discovery asks for `{ domain }` of the competitors; no other read names it.
    select: (columns?: object) =>
      chain(() => (columns && "domain" in columns ? state.competitors : state.rows)),
    selectDistinct: () => chain(() => state.competitors),
    insert: () => chain(() => []),
    update: () => chain(() => []),
    execute: () => chain(() => []),
    transaction: (work: (tx: unknown) => unknown) => work(db),
  };
  return {
    getDb: () => db,
    schema: new Proxy({}, { get: () => table }),
  };
});

import { createDeepSeekChat } from "../../src/build-intelligence/deepseek-llm.js";
import { reserveDirectSpendEntry } from "../../src/build-intelligence/spend-ledger.js";
import { PAID_JOBS, withPaidCallsSwitch } from "../../src/core/paid-calls.js";
import type { Scheduler } from "../../src/core/scheduler.js";
import { registerIntelligenceHandlers } from "../../src/intelligence/index.js";
import { createLlmPort, setLlmPortForTests } from "../../src/llm/index.js";
import { registerAeoHandlers } from "../../src/modules/aeo-geo/index.js";
import { registerBehaviorHandlers } from "../../src/modules/behavior-intelligence/index.js";
import { registerLinkHandlers } from "../../src/modules/link-building/index.js";
import { registerSearchMeasurementHandlers } from "../../src/modules/search-measurement/index.js";
import { registerSerpHandlers } from "../../src/modules/serp-intelligence/index.js";
import { registerVitalsHandlers } from "../../src/modules/web-vitals/index.js";
import { registerOutcomeReportHandlers } from "../../src/reporting/outcome-report-job.js";
import { DataForSeoClient } from "../../src/services/dataforseo.js";
import { registerMemoryHandlers } from "../../src/services/memory.js";
import { registerPlanExecutorHandlers } from "../../src/services/plan-executor.js";

const CLIENT = "11111111-1111-1111-1111-111111111111";
const DATAFORSEO = "api.dataforseo.com";
const DEEPSEEK = "deepseek.invalid";
const PERPLEXITY = "api.perplexity.ai";
const HUNTER = "api.hunter.io";

type Handler = (job: unknown) => Promise<void>;

/** What src/index.ts registers, on a scheduler that only remembers the handlers. */
function registeredHandlers(gated: boolean): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const recorder = {
    registerHandler: (name: string, handler: Handler) => handlers.set(name, handler),
    registerDefinition: vi.fn(),
  } as unknown as Scheduler;
  const scheduler = gated ? withPaidCallsSwitch(recorder) : recorder;
  registerSerpHandlers(scheduler);
  registerVitalsHandlers(scheduler);
  registerAeoHandlers(scheduler);
  registerLinkHandlers(scheduler);
  registerBehaviorHandlers(scheduler);
  registerSearchMeasurementHandlers(scheduler);
  registerPlanExecutorHandlers(scheduler);
  registerMemoryHandlers(scheduler);
  registerIntelligenceHandlers(scheduler);
  registerOutcomeReportHandlers(scheduler);
  return handlers;
}

const contentPlan = {
  payload: {
    routes: [
      {
        route_id: "roofing",
        path: "/roofing",
        purpose: "service",
        search_context: {
          primary_intent: "commercial",
          secondary_intents: [],
          primary_query: "metal roofing installation",
          supporting_queries: [],
          topics: [],
          entities: [],
        },
        business_facts: [],
        forbidden_claims: [],
        sections: [
          {
            section_id: "faq",
            component_class: "faq",
            slots: ["faq"],
            content_requirements: { questions: [] },
          },
        ],
      },
    ],
  },
};
const page = {
  pagePath: "/",
  totalPageviews: 10,
  avgTimeOnPage: 5,
  avgScrollDepth: 0.5,
  // Every read returns these rows, the client's own included: a client with its own key.
  posthogApiKey: "phc_own",
};
const evidenceSummary = {
  client: { industry: "roofing", market: "TX" },
  opportunity: {
    type: "page_experience_repair",
    target_path: "/",
    target_keyword: null,
    score: 40,
    urgency: 0.7,
    confidence: 0.8,
  },
  evidence: { lcp: 3800 },
  allowed_actions: ["page_speed_optimization"],
  forbidden_actions: ["site_redesign"],
};

interface Fixture {
  hosts: string[];
  reply?: string;
  rows?: Array<Record<string, unknown>>;
  competitors?: Array<{ domain: string }>;
}

/** Enough input for each paid job to reach every paid provider it uses. */
const FIXTURES: Record<string, Fixture> = {
  "serp:check-rankings": { hosts: [DATAFORSEO] },
  "serp:competitor-analysis": { hosts: [DATAFORSEO, DEEPSEEK], reply: "[]" },
  "serp:generate-surpass-plan": {
    hosts: [DEEPSEEK],
    reply: "[]",
    rows: [{ id: "g1", keyword: "k", gaps: [] }],
  },
  "serp:discoverability-rank-monitor": { hosts: [DATAFORSEO] },
  // Its questions are read from configuration or the content plan, never generated.
  "aeo:check-citations": { hosts: [PERPLEXITY] },
  "aeo:optimize-faqs": {
    hosts: [DEEPSEEK],
    reply: "[]",
    // Every read returns every row, so the plan must read as a citation check too.
    rows: [
      { ...contentPlan, query: "metal roofing", cited: true },
      { query: "how long does metal roofing installation take", cited: false },
    ],
  },
  "aeo:discoverability-citation-monitor": { hosts: [PERPLEXITY] },
  "links:discover-prospects": {
    hosts: [DATAFORSEO, DEEPSEEK, HUNTER],
    reply: '{"score":0.9}',
    competitors: [{ domain: "rival.example" }],
  },
  "links:snapshot-referring-domains": { hosts: [DATAFORSEO] },
  "links:process-outreach": {
    hosts: [DEEPSEEK],
    reply: "Hello",
    rows: [
      {
        id: "p1",
        targetUrl: "https://prospect.example/post",
        referringDomain: "prospect.example",
        targetPage: "/metal-roofing",
        contactEmail: "editor@prospect.example",
        tactic: "guest_post",
        count: 0,
      },
    ],
  },
  "behavior:generate-insights": {
    hosts: [DEEPSEEK],
    reply: "report",
    rows: ["/", "/a", "/b"].map((pagePath) => ({ ...page, pagePath })),
  },
  "intel:synthesize-plans": {
    hosts: [DEEPSEEK],
    rows: [{ actionLogId: "a1", clientId: CLIENT, decisionId: "d1", evidenceSummary }],
  },
};

/** Registered handlers that call no paid provider. */
const UNPAID_JOBS = [
  "serp:submit-for-indexing",
  "serp:execute-surpass-plans",
  "vitals:check-all-sources",
  "vitals:verify-discoverability",
  "behavior:pull-engagement",
  "serp:pull-search-console",
  "memory:promote-measured-outcomes",
  "intel:daily-triage",
  "intel:outcome-attribution",
  "intel:refresh-policy-state",
  "intel:lifecycle-sweep",
  "intel:weekly-portfolio",
  "reporting:refresh-materialized",
  // Written from the outcome report: no model is asked.
  "reports:weekly-summary",
  "reports:outcome-weekly",
];

async function runJob(name: string, gated: boolean): Promise<void> {
  const fixture = FIXTURES[name];
  const handler = registeredHandlers(gated).get(name);
  if (!fixture || !handler) throw new Error(`no fixture or handler for ${name}`);
  state.reply = fixture.reply ?? "{}";
  state.rows = fixture.rows ?? [];
  state.competitors = fixture.competitors ?? [];
  state.info.mockClear();
  await handler({
    data: {
      clientId: CLIENT,
      clientDomain: "client.example",
      clientConfig: {
        targetKeywords: [{ keyword: "metal roofing", priority: "high" }],
        discoverability: {
          site_spec: {
            schema: "l9.discoverability-site-spec/v1",
            origin: "https://client.example",
            pages: [{ path: "/metal-roofing", indexable: true }],
          },
          capabilities: { rank_monitor: true, citation_monitor: true, referring_domains: true },
        },
      },
    },
  });
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), "paid-calls-off-"));
  state.hosts = [];
  state.sendAlert.mockReset();
  state.config = {
    DATAFORSEO_LOGIN: "login",
    DATAFORSEO_PASSWORD: "pass",
    DATAFORSEO_TIMEOUT_MS: 90_000,
    DEEPSEEK_API_KEY: "deepseek",
    DEEPSEEK_MODEL: "deepseek-v4-pro",
    DEEPSEEK_BASE_URL: `https://${DEEPSEEK}`,
    PERPLEXITY_API_KEY: "perplexity",
    HUNTER_API_KEY: "hunter",
    SERP_MAX_KEYWORDS_PER_RUN: 100,
    SERP_UNRANKED_COMPETITOR_KEYWORDS: 3,
    DISCOVERABILITY_MAX_KEYWORDS: 5,
    DEFAULT_CLIENT_MONTHLY_BUDGET: 200,
    DEFAULT_CLIENT_WEEKLY_CEILING: 100,
    GLOBAL_MONTHLY_HARD_CEILING: 2000,
    DAILY_SPEND_CAP: undefined,
    INTELLIGENCE_MODE: "full",
    INTELLIGENCE_LLM_PLANNING_ENABLED: true,
    INTELLIGENCE_SYNTHESIS_BATCH_SIZE: 10,
    INTELLIGENCE_SIGNAL_COOLDOWN_DAYS: 7,
    INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS: 30,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      state.hosts.push(new URL(url).hostname);
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: state.reply } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
  // Built on the current settings each time; only the backoff clock is replaced.
  setLlmPortForTests(null);
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
    fn();
    return 0 as never;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLlmPortForTests(null);
  rmSync(state.dir, { recursive: true, force: true });
});

const PAID = [...PAID_JOBS].sort();

describe("the list of paid jobs", () => {
  it("accounts for every registered handler: paid, or listed here as unpaid", () => {
    const registered = [...registeredHandlers(true).keys()].sort();
    expect(registered).toEqual([...PAID, ...UNPAID_JOBS].sort());
    expect(Object.keys(FIXTURES).sort()).toEqual(PAID);
  });
});

describe("the process entry point", () => {
  it("registers every handler behind the switch", () => {
    const source = readFileSync("src/index.ts", "utf8");
    expect(source).toContain("const handlers = withPaidCallsSwitch(scheduler);");
    const calls = [...source.matchAll(/^ {2}register\w+Handlers\((\w+)\);$/gm)].map((m) => m[1]);
    expect(calls).toHaveLength(10);
    expect(new Set(calls)).toEqual(new Set(["handlers"]));
  });
});

describe("DAILY_SPEND_CAP=0", () => {
  it.each(PAID)("%s: dispatches with no cap, and is skipped cleanly at 0", async (name) => {
    await runJob(name, true);
    expect([...new Set(state.hosts)].sort()).toEqual([...(FIXTURES[name]?.hosts ?? [])].sort());

    state.hosts = [];
    state.sendAlert.mockReset();
    state.config.DAILY_SPEND_CAP = 0;
    setLlmPortForTests(null);
    await expect(runJob(name, true)).resolves.toBeUndefined();
    expect(state.hosts).toEqual([]);
    expect(state.sendAlert).not.toHaveBeenCalled();
    // One line, and it names the setting.
    expect(state.info.mock.calls.filter(([, m]) => String(m).includes("Job skipped"))).toEqual([
      [{ jobName: name, clientId: CLIENT }, expect.stringContaining("DAILY_SPEND_CAP=0")],
    ]);
  });

  it.each(PAID)("%s: no request leaves even without the job skip", async (name) => {
    state.config.DAILY_SPEND_CAP = 0;
    await runJob(name, false).catch(() => undefined);
    expect(state.hosts).toEqual([]);
  });

  it("looks up no address at Hunter, which is not on the ledger", async () => {
    // Only the Hunter guard is under test: the calls before it stay allowed.
    const allowed = { ...state.config };
    let reads = 0;
    state.config = new Proxy(allowed, {
      get: (target, key) => {
        if (key === "HUNTER_API_KEY") reads++;
        return key === "DAILY_SPEND_CAP" && reads > 0 ? 0 : target[String(key)];
      },
    });
    await runJob("links:discover-prospects", false);
    expect(reads).toBeGreaterThan(0);
    expect(state.hosts).toContain(DATAFORSEO);
    expect(state.hosts).not.toContain(HUNTER);
  });

  it("refuses a DataForSEO client built without a ledger, as the manual scripts do", async () => {
    const lookup = () => new DataForSeoClient().getBacklinkProfile("a.example");
    await lookup();
    expect(state.hosts).toEqual([DATAFORSEO]);
    state.hosts = [];
    state.config.DAILY_SPEND_CAP = 0;
    await expect(lookup()).rejects.toThrow(/DAILY_SPEND_CAP=0/);
    expect(state.hosts).toEqual([]);
  });

  it("refuses a build's calls too, priced or not, and says why", async () => {
    const reserve = (usd: number | null) =>
      reserveDirectSpendEntry({
        dir: state.dir,
        clientId: "acme",
        buildId: "build-1",
        usd,
        ceilings: { monthlyUsd: 200, weeklyUsd: 100, globalMonthlyUsd: 2000, dailyUsd: 0 },
        now: new Date(),
      });
    expect(reserve(0.004)).toEqual({ refused: "off" });
    expect(reserve(null)).toEqual({ refused: "off" });
    state.config.DAILY_SPEND_CAP = 0;
    const port = createLlmPort(() => createDeepSeekChat());
    await expect(
      port.complete({
        profile: "serp-analysis",
        clientId: "acme",
        module: "m",
        purpose: "p",
        systemPrompt: "s",
        userPrompt: "u",
        output: "text",
      }),
    ).rejects.toThrow(/Paid provider calls are off \(DAILY_SPEND_CAP=0\): builds and paid jobs/);
    expect(state.hosts).toEqual([]);
  });
});
