/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

/**
 * Provider failures through the REAL route, the REAL producer and the REAL
 * provider client; only the network is faked. The producers sit between the
 * client and the status mapping, so a mapping proven with a producer double
 * says nothing about what a caller receives (PR #232 review).
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIRST_PARTY_AUTHORITY_SCHEMA,
  type PageContentContractRoute,
  type PageContentContractV1,
  sealIntelligenceArtifact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import axios from "axios";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildIntelligenceLlm } from "../../src/build-intelligence/deepseek-llm.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    OPERATOR_API_KEY: "op-key",
    SEO_BOT_API_KEY: "machine-key",
    TRUST_PROXY: false,
    DASHBOARD_ALLOWED_ORIGINS: undefined,
    SEO_BOT_JUDGE_ENFORCEMENT: "advisory",
    DATAFORSEO_LOGIN: "login",
    DATAFORSEO_PASSWORD: "pass",
    DATAFORSEO_TIMEOUT_MS: 90_000,
    DEFAULT_CLIENT_MONTHLY_BUDGET: 200,
    DEFAULT_CLIENT_WEEKLY_CEILING: 100,
    GLOBAL_MONTHLY_HARD_CEILING: 2000,
    DAILY_SPEND_CAP: undefined,
  }),
}));

const holder = vi.hoisted(() => ({ llm: null as unknown }));

vi.mock("../../src/build-intelligence/deepseek-llm.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/build-intelligence/deepseek-llm.js")>()),
  getDeepSeekBuildIntelligenceLlm: () => holder.llm as BuildIntelligenceLlm,
}));

import { registerBuildIntelligenceRoutes } from "../../src/api/build-intelligence.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";
import { createDeepSeekBuildIntelligenceLlm } from "../../src/build-intelligence/deepseek-llm.js";
import {
  _resetRunEvidenceStore,
  _setRunEvidenceStateRootForTests,
} from "../../src/build-intelligence/run-evidence-store.js";
import { _setStructuredContentResumeRootForTests } from "../../src/build-intelligence/structured-content-resume.js";
import { answerBlueprintPrompt } from "../build-intelligence/fixtures/contract-following-model.js";
import { completionResponse } from "../build-intelligence/fixtures/fake-deepseek.js";
import { THIN_FACTS_CONTRACT } from "../build-intelligence/fixtures/thin-facts-plumbing.js";

const AUTH = { authorization: "Bearer machine-key" };
const CLIENT = "client-real-producer";
const BUILD = "build-real-producer";

let app: FastifyInstance;
let dir: string;

/** Each call answers with the next reply; the last one repeats. */
function installTransport(...replies: Array<(init: RequestInit) => Response>) {
  let next = 0;
  const transport = vi.fn((_url: string, init: RequestInit) => {
    const reply = replies[Math.min(next, replies.length - 1)];
    next += 1;
    return Promise.resolve((reply as (init: RequestInit) => Response)(init));
  });
  holder.llm = createDeepSeekBuildIntelligenceLlm({
    env: { DEEPSEEK_API_KEY: "test-key" },
    transport,
    ledgerDir: dir,
    sleep: () => Promise.resolve(),
  });
  return transport;
}

const refused = (status: number) => () => new Response("{}", { status });

const unfinished = (finishReason: string | null) => () =>
  new Response(
    JSON.stringify({
      choices:
        finishReason === null
          ? []
          : [{ index: 0, message: { content: '{"route' }, finish_reason: finishReason }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

/** The model's reply to a blueprint prompt, following the prompt's own contract. */
function blueprintAnswer(init: RequestInit): Response {
  const body = JSON.parse(String(init.body)) as {
    messages: Array<{ role: string; content: string }>;
  };
  const user = body.messages.find((message) => message.role === "user")?.content ?? "";
  return completionResponse(answerBlueprintPrompt(user));
}

function postStructuredContent() {
  const ref = { artifact_type: "website_build_blueprint", artifact_id: "x", payload_digest: "y" };
  const contract = sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: CLIENT,
    build_id: BUILD,
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload: {
      schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
      compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
      inputs: {
        website_build_blueprint: ref,
        seo_content_blueprint: { ...ref, artifact_type: "seo_content_blueprint" },
        business_facts_digest: "abc",
      },
      routes: [THIN_FACTS_CONTRACT[0] as PageContentContractRoute],
    } as PageContentContractV1,
  });
  return app.inject({
    method: "POST",
    url: "/api/build-intelligence/structured-content",
    headers: AUTH,
    payload: { client_id: CLIENT, build_id: BUILD, page_content_contract: contract },
  });
}

function postBlueprint() {
  return app.inject({
    method: "POST",
    url: "/api/build-intelligence/seo-content-blueprint",
    headers: AUTH,
    payload: {
      client_id: CLIENT,
      build_id: BUILD,
      first_party_authority: {
        schema: FIRST_PARTY_AUTHORITY_SCHEMA,
        market_research: "not_requested",
        domain_spec_digest: "a".repeat(64),
        donor_count: 0,
      },
      routes: [{ route_id: "/", path: "/", purpose: "Home" }],
      business_facts: [],
    },
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bi-real-producer-"));
  // The spend ledger and the audit evidence live under the working directory.
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  _setRunEvidenceStateRootForTests(join(dir, "state"));
  _setStructuredContentResumeRootForTests(join(dir, "resume"));
  _resetRateLimiter();
  _resetRunEvidenceStore();
  app = Fastify({ logger: false });
  registerApiSecurity(app);
  await registerBuildIntelligenceRoutes(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  holder.llm = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  _setStructuredContentResumeRootForTests(undefined);
  _setRunEvidenceStateRootForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe("structured-content route: a provider failure is never answered as rejected content", () => {
  it.each([401, 403])(
    "answers a credential refused on the first generation (HTTP %i) as 500 after one dispatch",
    async (status) => {
      const transport = installTransport(refused(status));
      const res = await postStructuredContent();
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({
        error: "DEEPSEEK_PROVIDER_AUTH_FAILED",
        provider_fault: "credential",
        retryable: false,
      });
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  it.each([401, 403])(
    "answers a credential refused on the route's repair (HTTP %i) as 500 after one refused dispatch",
    async (status) => {
      // The first draft is not a route, so the one content repair runs.
      const transport = installTransport(() => completionResponse({}), refused(status));
      const res = await postStructuredContent();
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({
        error: "DEEPSEEK_PROVIDER_AUTH_FAILED",
        provider_fault: "credential",
        retryable: false,
      });
      expect(transport).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["insufficient_system_resource", 502],
    ["aborted", 502],
    [null, 502],
    ["length", 422],
    ["content_filter", 422],
  ])("answers finish_reason %s with %i after one dispatch", async (finishReason, status) => {
    const transport = installTransport(unfinished(finishReason));
    const res = await postStructuredContent();
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({
      error: "LLM_OUTPUT_TRUNCATED",
      finish_reason: finishReason,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("answers a spend ledger that fails before the repair as 503, not as a shape failure", async () => {
    const transport = installTransport(() => {
      writeFileSync(join(dir, "spend-ledger.json"), "not json");
      return completionResponse({});
    });
    const res = await postStructuredContent();
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("SPEND_LEDGER_IO_ERROR");
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("blueprint route: a failure inside a batch keeps its own type and status", () => {
  /** Answers the global-intent call, then leaves the ledger as `content`. */
  const thenLedger = (content: string) => (init: RequestInit) => {
    writeFileSync(join(dir, "spend-ledger.json"), content);
    return blueprintAnswer(init);
  };

  it("answers a ledger that becomes unreadable after the first call with 503", async () => {
    const transport = installTransport(thenLedger("not json"));
    const res = await postBlueprint();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: "SPEND_LEDGER_IO_ERROR",
      operation: "SEO_CONTENT_BLUEPRINT",
      batch: "batch-1",
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("answers a budget spent before the batch with 402", async () => {
    const spent = { clientId: CLIENT, buildId: BUILD, usd: 1_000, at: new Date().toISOString() };
    const transport = installTransport(thenLedger(JSON.stringify({ entries: [spent] })));
    const res = await postBlueprint();
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ error: "SPEND_CAP_REFUSED", batch: "batch-1" });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("answers a credential refused in a batch with 500", async () => {
    const transport = installTransport(blueprintAnswer, refused(401));
    const res = await postBlueprint();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: "DEEPSEEK_PROVIDER_AUTH_FAILED",
      provider_fault: "credential",
      batch: "batch-1",
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe("competitive-landscape route: failed SERP tasks", () => {
  const post = () =>
    app.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: AUTH,
      payload: {
        client_id: CLIENT,
        build_id: BUILD,
        market: { niche: "crm", country: "United States", language: "English" },
        seed_queries: [{ query: "crm consulting", intent: "commercial" }],
        desired_donor_count: 1,
      },
    });

  /** Let the client's real re-submission backoff elapse on a fake clock. */
  async function settled<T>(run: PromiseLike<T>): Promise<T> {
    let done = false;
    const result = Promise.resolve(run).finally(() => {
      done = true;
    });
    while (!done) {
      await vi.advanceTimersByTimeAsync(2_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return result;
  }

  it.each([40202, 40501])(
    "answers a cohort no task could support (every task %i) as incomplete evidence, and a re-run of the build buys nothing",
    async (status) => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const provider = vi.spyOn(axios, "post").mockResolvedValue({
        data: {
          status_code: 20000,
          tasks: [{ status_code: status, status_message: "refused", result: null }],
        },
      });
      const first = await settled(post());
      expect(first.statusCode).toBe(422);
      expect(first.json().error).toBe("COMPETITIVE_EVIDENCE_INCOMPLETE");
      expect(first.json().message).toContain('q1 ("crm consulting")');
      const seedCalls = provider.mock.calls.filter(
        ([, tasks]) => (tasks as Array<{ keyword: string }>)[0]?.keyword === "crm consulting",
      );
      // A transient task is re-submitted within the three-call budget first.
      expect(seedCalls).toHaveLength(status === 40202 ? 3 : 1);

      // Why this is not a retryable 502: the failed purchases are remembered
      // for the build, so asking again dispatches nothing and answers the same.
      provider.mockClear();
      const again = await settled(post());
      expect(again.statusCode).toBe(422);
      expect(provider).not.toHaveBeenCalled();
    },
  );
});
