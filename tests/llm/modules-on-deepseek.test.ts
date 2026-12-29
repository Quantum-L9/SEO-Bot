/* L9_META
 * layer: test
 * role: llm_port_acceptance_test
 * status: active
 */

/**
 * Campaign 8 SB-3b acceptance (ADR-0018). With OPENROUTER_API_KEY and
 * PERPLEXITY_API_KEY absent, every migrated module's LLM call goes through the
 * real port, the real DeepSeek adapter and the shared DeepSeek transport
 * (`createDeepSeekChat`), reaching a fake HTTP transport only. The router
 * package is never imported: its mock throws if it is.
 *
 * The configuration is mocked as it is with campaign 8 SB-3a (router and
 * Perplexity keys optional at boot); this file does not exercise the boot
 * schema itself.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withProps } from "../support/with-props.js";

const routerImported = vi.hoisted(() => ({ count: 0 }));
vi.mock("@quantum-l9/llm-router", () => {
  routerImported.count += 1;
  throw new Error("@quantum-l9/llm-router must not be imported without router keys");
});

const settings = vi.hoisted(() => ({
  DEEPSEEK_API_KEY: "test-ds-key",
  DEEPSEEK_MODEL: "deepseek-v4-pro",
  DEEPSEEK_BASE_URL: "https://deepseek.invalid",
  DEFAULT_CLIENT_MONTHLY_BUDGET: 200,
  DEFAULT_CLIENT_WEEKLY_TARGET: 50,
  DEFAULT_CLIENT_WEEKLY_CEILING: 100,
  GLOBAL_MONTHLY_HARD_CEILING: 2000,
  SURGE_THRESHOLD: 0.8,
  DAILY_SPEND_CAP: undefined as number | undefined,
  INTELLIGENCE_LLM_PLANNING_ENABLED: true,
  INTELLIGENCE_MODE: "route_llm",
  INTELLIGENCE_ALLOW_OUTREACH_ROUTING: false,
  INTELLIGENCE_ALLOW_SITE_MUTATION: false,
  LINK_OUTREACH_FROM_EMAIL: "outreach@example.invalid",
}));
vi.mock("../../src/core/config.js", () => ({ getConfig: () => settings }));

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/services/memory.js", () => ({ hydrateSeoContext: async () => "" }));
const earlier = vi.hoisted(() => ({ failures: [] as EarlierFailure[] }));
vi.mock("../../src/intelligence/earlier-failures.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/intelligence/earlier-failures.js")>()),
  loadEarlierFailures: async () => earlier.failures,
}));
vi.mock("../../src/services/notifications.js", () => ({
  getNotificationService: () => ({
    sendAlert: vi.fn(async () => undefined),
    sendWeeklyReport: vi.fn(async () => undefined),
  }),
}));

/** Rows every select resolves to; inserts and updates resolve to []. */
const dbRows = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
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
      apply() {
        return chain(result);
      },
    });
  const db = {
    select: () => chain(() => dbRows.rows),
    insert: () => chain(() => []),
    update: () => chain(() => []),
    delete: () => chain(() => []),
    execute: async () => ({ rows: [] }),
  };
  const table = new Proxy({}, { get: (_t, column) => ({ name: String(column) }) });
  const schema = new Proxy({}, { get: () => table });
  // Drafts are taken in a transaction, under a lock.
  const inTransaction = withProps(db, {
    execute: async () => ({ rows: [] }),
    transaction: async (work: (tx: unknown) => unknown) => work(inTransaction),
  });
  return { getDb: () => inTransaction, schema };
});

import { createDeepSeekChat } from "../../src/build-intelligence/deepseek-llm.js";
import type { EarlierFailure } from "../../src/intelligence/earlier-failures.js";
import { synthesizeActionSelection } from "../../src/intelligence/plan-synthesizer.js";
import { createLlmPort, setLlmPortForTests } from "../../src/llm/index.js";
import { DEFAULT_LLM_PROFILE_CONFIG } from "../../src/llm/profile-config.js";
import { registerAeoHandlers, runCitationCheck } from "../../src/modules/aeo-geo/index.js";
import { generateRecommendations } from "../../src/modules/behavior-intelligence/recommendations.js";
import { registerLinkHandlers } from "../../src/modules/link-building/index.js";
import { registerSerpHandlers } from "../../src/modules/serp-intelligence/index.js";
import { LlmRunRecorder } from "../../src/services/llm-run-recorder.js";

interface SentRequest {
  url: string;
  body: Record<string, unknown>;
}

const CLIENT = "11111111-1111-1111-1111-111111111111";
let sent: SentRequest[] = [];
let ledgerDir = "";
let reply = "{}";

function completion(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content } }],
      usage: { prompt_tokens: 120, completion_tokens: 30 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function installPort(): void {
  setLlmPortForTests(
    createLlmPort(() =>
      createDeepSeekChat({
        ledgerDir,
        transport: async (url, init) => {
          sent.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
          return completion(reply);
        },
        sleep: async () => undefined,
      }),
    ),
  );
}

function handlers(
  register: (scheduler: never) => void,
): Map<string, (job: unknown) => Promise<void>> {
  const map = new Map<string, (job: unknown) => Promise<void>>();
  register({
    registerHandler: (name: string, handler: (job: unknown) => Promise<void>) =>
      map.set(name, handler),
  } as never);
  return map;
}

const job = (data: Record<string, unknown>) => ({ data }) as never;

beforeEach(() => {
  sent = [];
  reply = "{}";
  dbRows.rows = [];
  ledgerDir = mkdtempSync(path.join(tmpdir(), "llm-port-ledger-"));
  installPort();
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
    fn();
    return 0 as never;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  setLlmPortForTests(null);
  rmSync(ledgerDir, { recursive: true, force: true });
});

function expectDeepSeekCall(profile: keyof typeof DEFAULT_LLM_PROFILE_CONFIG.profiles): void {
  expect(sent.length).toBeGreaterThan(0);
  const request = sent[0] as SentRequest;
  expect(request.url).toBe("https://deepseek.invalid/chat/completions");
  expect(request.body.model).toBe(DEFAULT_LLM_PROFILE_CONFIG.profiles[profile]?.model);
  expect(request.body.thinking).toEqual({ type: "disabled" });
}

describe("migrated modules run on DeepSeek with no router keys", () => {
  it("SERP surpass plan (serp-analysis)", async () => {
    reply = "[]";
    dbRows.rows = [
      {
        id: "g1",
        keyword: "metal roofing",
        clientUrl: "https://a.example",
        competitorUrl: "https://b.example",
        gaps: [],
      },
    ];
    await handlers(registerSerpHandlers as never).get("serp:generate-surpass-plan")?.(
      job({ clientId: CLIENT, clientDomain: "a.example" }),
    );
    expectDeepSeekCall("serp-analysis");
    // Free text: no JSON-object format is asked for.
    expect(sent[0]?.body.response_format).toBeUndefined();
    expect(JSON.stringify(sent[0]?.body)).not.toContain("without success");
  });

  it("SERP surpass plan: is told what already failed for this keyword, and only for it", async () => {
    reply = "[]";
    const failure = (entityId: string, learnings: string, targetMetric = "serp_position") => ({
      action: "meta_title_update",
      targetMetric,
      entityId,
      learnings,
      measuredOn: "2026-12-01",
    });
    earlier.failures = [
      failure("metal roofing", "REFUTED: 4 to 9."),
      failure("slate roofing", "OTHER KEYWORD"),
      failure("metal roofing", "OTHER METRIC", "aeo_citation_rate"),
    ];
    dbRows.rows = [{ id: "g1", keyword: "metal roofing", gaps: [] }];
    try {
      await handlers(registerSerpHandlers as never).get("serp:generate-surpass-plan")?.(
        job({ clientId: CLIENT, clientDomain: "a.example" }),
      );
    } finally {
      earlier.failures = [];
    }
    const prompt = JSON.stringify(sent[0]?.body);
    expect(prompt).toContain("- meta_title_update, measured 2026-12-01: REFUTED: 4 to 9.");
    expect(prompt).not.toMatch(/OTHER KEYWORD|OTHER METRIC/);
  });

  it("link-building outreach pitch (link-prospecting)", async () => {
    reply = "Hello there";
    dbRows.rows = [
      {
        id: "p1",
        targetUrl: "https://prospect.example/post",
        referringDomain: "prospect.example",
        targetPage: "/metal-roofing",
        contactEmail: "editor@prospect.example",
        contactName: "Editor",
        tactic: "resource",
        domainRating: 40,
        relevanceScore: 0.8,
        count: 0,
      },
    ];
    await handlers(registerLinkHandlers as never).get("links:process-outreach")?.(
      job({ clientId: CLIENT, clientDomain: "a.example", clientConfig: {} }),
    );
    expectDeepSeekCall("link-prospecting");
  });

  it("behaviour recommendations (behavior-recommendations)", async () => {
    reply = JSON.stringify({ options: [], recommended: "a", rationale: "r" });
    await generateRecommendations(CLIENT, [
      {
        pagePath: "/",
        metric: "bounce_rate",
        currentValue: 0.8,
        benchmarkValue: 0.5,
        severity: "high",
      } as never,
    ]);
    expectDeepSeekCall("behavior-recommendations");
  });

  it("AEO FAQ optimization (aeo-content)", async () => {
    reply = "[]";
    // FAQ optimization runs on the route-owned content plan (campaign 10): one
    // sealed PageContentContract row and one observed un-cited query. Every
    // select resolves to these rows, so the plan reads as a citation check too.
    dbRows.rows = [
      {
        query: "metal roofing",
        cited: true,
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
      },
      { query: "how long does metal roofing installation take", cited: false },
    ];
    await handlers(registerAeoHandlers as never).get("aeo:optimize-faqs")?.(
      job({ clientId: CLIENT, clientDomain: "a.example", clientConfig: {} }),
    );
    expectDeepSeekCall("aeo-content");
  });

  it("plan synthesis (plan-synthesis) asks for a JSON object", async () => {
    reply = JSON.stringify({
      summary: "speed",
      ranked: [{ action: "page_speed_optimization", rationale: "LCP", confidence: 0.8 }],
    });
    const selection = await synthesizeActionSelection(
      {
        client: { industry: "legal", market: "NC" },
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
      } as never,
      CLIENT,
    );
    expectDeepSeekCall("plan-synthesis");
    expect(sent[0]?.body.response_format).toEqual({ type: "json_object" });
    expect(selection?.ranked[0]?.action).toBe("page_speed_optimization");
  });

  it("never imports the router package", () => {
    expect(routerImported.count).toBe(0);
  });
});

describe("answer-engine observation without its key (campaign 8 Q4)", () => {
  it("returns a typed not-configured result and sends nothing", async () => {
    const outcome = await runCitationCheck(
      job({ clientId: CLIENT, clientDomain: "a.example", clientConfig: { aeoQueries: ["q"] } }),
    );
    expect(outcome).toEqual({
      status: "not_configured",
      engine: "perplexity",
      key: "PERPLEXITY_API_KEY",
    });
    expect(sent).toHaveLength(0);
  });
});

describe("shared transport receipts and spend", () => {
  it("records one DeepSeek attempt receipt per dispatch, through the port", async () => {
    const recorder = new LlmRunRecorder("seo-run:port-acceptance");
    reply = "{}";
    const { getLlmPort } = await import("../../src/llm/index.js");
    await getLlmPort().completeJson(
      {
        profile: "plan-synthesis",
        clientId: CLIENT,
        module: "intelligence",
        purpose: "unit",
        systemPrompt: "Respond in JSON.",
        userPrompt: "{}",
        recorder,
      },
      { validate: (value) => value },
    );
    const receipts = recorder.providerAttemptReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      operation: "profile:plan-synthesis",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      dispatched: true,
      outcome: "OK",
      prompt_tokens: 120,
      completion_tokens: 30,
    });
    expect(receipts[0]?.cost_usd).toBeGreaterThan(0);
    recorder.close();
  });

  it("refuses over the spend ceiling before any dispatch", async () => {
    settings.DAILY_SPEND_CAP = 0.000001;
    try {
      installPort();
      const { getLlmPort } = await import("../../src/llm/index.js");
      await expect(
        getLlmPort().complete({
          profile: "serp-analysis",
          clientId: CLIENT,
          module: "serp-intelligence",
          purpose: "unit",
          systemPrompt: "s",
          userPrompt: "u",
          output: "text",
        }),
      ).rejects.toMatchObject({ code: "LLM_SPEND_REFUSED" });
      expect(sent).toHaveLength(0);
    } finally {
      settings.DAILY_SPEND_CAP = undefined;
    }
  });
});
