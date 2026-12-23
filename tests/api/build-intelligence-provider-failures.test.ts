/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    OPERATOR_API_KEY: "op-key",
    SEO_BOT_API_KEY: "machine-key",
    TRUST_PROXY: false,
    DASHBOARD_ALLOWED_ORIGINS: undefined,
    DATAFORSEO_LOGIN: "dfs-login@example.test",
    DATAFORSEO_PASSWORD: "fixture-password",
    DATAFORSEO_TIMEOUT_MS: 90_000,
  }),
}));

/**
 * The blueprint producer is replaced by a scenario that drives the REAL
 * DeepSeek client through a recorded/fake transport, so the provider failure
 * reaching the API is the one the client actually raises. No network call.
 */
const scenario = vi.hoisted(() => ({
  run: null as null | ((deps: { recorder?: unknown }) => Promise<never>),
}));

vi.mock("../../src/build-intelligence/seo-content-blueprint.js", () => {
  class SeoContentBlueprintBatchInvalidError extends Error {
    readonly code = "SEO_CONTENT_BLUEPRINT_BATCH_INVALID";
  }
  return {
    createSEOContentBlueprintWithEvidence: vi.fn(
      async (_request: unknown, deps: { recorder?: unknown }) => {
        if (!scenario.run) throw new Error("no scenario");
        return scenario.run(deps);
      },
    ),
    CompetitiveLandscapeInputInvalidError: class extends Error {},
    CompetitiveLandscapeRefMismatchError: class extends Error {},
    RouteSetMismatchError: class extends Error {},
    SeoContentBlueprintInvalidError: class extends Error {},
    SeoContentBlueprintBatchInvalidError,
  };
});

import { FIRST_PARTY_AUTHORITY_SCHEMA } from "@quantum-l9/bot-interop";
import { registerBuildIntelligenceRoutes } from "../../src/api/build-intelligence.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";
import { createDeepSeekBuildIntelligenceLlm } from "../../src/build-intelligence/deepseek-llm.js";
import { _resetRunEvidenceStore } from "../../src/build-intelligence/run-evidence-store.js";
import { runIdFor } from "../../src/build-intelligence/run-llm-audit.js";
import * as blueprint from "../../src/build-intelligence/seo-content-blueprint.js";
import {
  DataForSeoClient,
  DataForSeoProviderAuthError,
  DataForSeoUnavailableError,
} from "../../src/services/dataforseo.js";
import type { LlmRunRecorder } from "../../src/services/llm-run-recorder.js";

const AUTH = { authorization: "Bearer machine-key" };
const CLIENT = "client-qap";
const BUILD = "build-qap-1";

/** Recorded shape of a DeepSeek reply that spent its budget on reasoning. */
function deepSeekReply(content: string, finishReason: string, usage: Record<string, unknown>) {
  return new Response(
    JSON.stringify({
      id: "recorded",
      object: "chat.completion",
      model: "deepseek-v4-pro",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
      usage,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

const TRUNCATED_USAGE = {
  prompt_tokens: 6_000,
  completion_tokens: 4_000,
  total_tokens: 10_000,
  completion_tokens_details: { reasoning_tokens: 3_900 },
  prompt_tokens_details: { cached_tokens: 0 },
  prompt_cache_hit_tokens: 0,
  prompt_cache_miss_tokens: 6_000,
};

const OK_USAGE = {
  prompt_tokens: 1_000,
  completion_tokens: 200,
  total_tokens: 1_200,
  prompt_cache_hit_tokens: 0,
  prompt_cache_miss_tokens: 1_000,
};

let ledgerDir: string;
let app: FastifyInstance;

/** A recognisable key: no response body or evidence document may contain it. */
const SECRET_KEY = ["sk", "test", "credential", "9f3b1c7e2a"].join("-");

function expectNoCredential(...texts: string[]): void {
  for (const text of texts) {
    expect(text).not.toContain(SECRET_KEY);
    expect(text).not.toContain(SECRET_KEY.slice(-8));
    expect(text).not.toMatch(/bearer|authorization/i);
  }
}

function llmWith(
  transport: (url: string, init: RequestInit) => Promise<Response>,
  ceilings?: { monthlyUsd: number; weeklyUsd: number; globalMonthlyUsd: number },
  env: Record<string, string> = { DEEPSEEK_API_KEY: SECRET_KEY },
) {
  return createDeepSeekBuildIntelligenceLlm({
    env,
    transport,
    ledgerDir,
    // Transport retries back off for real in production; tests do not wait.
    sleep: () => Promise.resolve(),
    ...(ceilings ? { ceilings } : {}),
  });
}

function blueprintCall(
  llm: ReturnType<typeof llmWith>,
  recorder: unknown,
  purpose: string,
  validate: (value: unknown) => unknown = (value) => value,
) {
  return llm.strategizeJson({
    clientId: CLIENT,
    buildId: BUILD,
    module: "build-intelligence",
    purpose,
    systemPrompt: "json",
    userPrompt: "routes",
    expectedOutputTokens: 4_000,
    validate,
    recorder: recorder as LlmRunRecorder,
  });
}

async function postBlueprint() {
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

async function attempts() {
  return app.inject({
    method: "GET",
    url: `/api/build-intelligence/run-evidence/${runIdFor(CLIENT, BUILD)}/provider-attempts`,
    headers: AUTH,
  });
}

beforeEach(async () => {
  ledgerDir = mkdtempSync(join(tmpdir(), "bi-provider-failures-"));
  _resetRateLimiter();
  _resetRunEvidenceStore();
  vi.mocked(blueprint.createSEOContentBlueprintWithEvidence).mockClear();
  app = Fastify({ logger: false });
  registerApiSecurity(app);
  await registerBuildIntelligenceRoutes(app);
  await app.ready();
});

afterEach(async () => {
  scenario.run = null;
  await app.close();
  rmSync(ledgerDir, { recursive: true, force: true });
});

describe("build-intelligence — typed provider failures (no generic 500)", () => {
  it("answers a truncated batch with LLM_OUTPUT_TRUNCATED, operation, batch and token measurements, and records the failed leg", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(deepSeekReply("[]", "stop", OK_USAGE))
      .mockResolvedValueOnce(deepSeekReply('{"routes":[{"route_id"', "length", TRUNCATED_USAGE));
    scenario.run = async ({ recorder }) => {
      const llm = llmWith(transport);
      await blueprintCall(llm, recorder, `seo-content-blueprint:global-intent:${BUILD}`);
      await blueprintCall(llm, recorder, `seo-content-blueprint:batch-2:${BUILD}`);
      throw new Error("unreachable");
    };

    const res = await postBlueprint();
    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body).toMatchObject({
      error: "LLM_OUTPUT_TRUNCATED",
      operation: "SEO_CONTENT_BLUEPRINT",
      batch: "batch-2",
      attempt: "initial",
      policy: "structured-json/thinking-disabled@1",
      finish_reason: "length",
      max_tokens: 4_000,
      completion_tokens: 4_000,
      prompt_tokens: 6_000,
      reasoning_tokens: 3_900,
    });
    // Truncation is never repaired: two calls, not three.
    expect(transport).toHaveBeenCalledTimes(2);
    expectNoCredential(res.body);

    const evidence = await attempts();
    expect(evidence.statusCode).toBe(200);
    const doc = evidence.json();
    expect(doc.attempt_count).toBe(2);
    expect(doc.attempts.map((a: { outcome: string }) => a.outcome)).toEqual([
      "OK",
      "OUTPUT_TRUNCATED",
    ]);
    expect(doc.attempts[1]).toMatchObject({
      batch: "batch-2",
      finish_reason: "length",
      max_tokens: 4_000,
      reasoning_tokens: 3_900,
      dispatched: true,
    });
    expect(doc.leg_failures).toEqual([
      {
        leg: "seo_content_blueprint",
        code: "LLM_OUTPUT_TRUNCATED",
        operation: "SEO_CONTENT_BLUEPRINT",
        batch: "batch-2",
      },
    ]);
    const sum = doc.attempts.reduce(
      (total: number, a: { cost_usd: number | null }) => total + (a.cost_usd ?? 0),
      0,
    );
    expect(doc.spend_usd).toBeCloseTo(sum, 12);
    expect(doc.spend_usd).toBeGreaterThan(0);
  });

  it("maps a spend-cap refusal to 402 SPEND_CAP_REFUSED with the operation and batch", async () => {
    const transport = vi.fn();
    scenario.run = async ({ recorder }) => {
      const llm = llmWith(transport, {
        monthlyUsd: 0.000001,
        weeklyUsd: 100,
        globalMonthlyUsd: 100,
      });
      await blueprintCall(llm, recorder, `seo-content-blueprint:global-intent:${BUILD}`);
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({
      error: "SPEND_CAP_REFUSED",
      operation: "SEO_CONTENT_BLUEPRINT",
      batch: "global-intent",
    });
    expect(transport).not.toHaveBeenCalled();
    const doc = (await attempts()).json();
    expect(doc.attempts).toHaveLength(1);
    expect(doc.attempts[0]).toMatchObject({
      outcome: "SPEND_CAP_REFUSED",
      dispatched: false,
      cost_usd: 0,
    });
    expect(doc.spend_usd).toBe(0);
  });

  it("maps a transport failure to 502 DEEPSEEK_TRANSPORT_ERROR and records an unpriced attempt", async () => {
    const transport = vi.fn().mockResolvedValue(new Response("upstream down", { status: 503 }));
    scenario.run = async ({ recorder }) => {
      await blueprintCall(llmWith(transport), recorder, `seo-content-blueprint:batch-1:${BUILD}`);
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: "DEEPSEEK_TRANSPORT_ERROR", batch: "batch-1" });
    const doc = (await attempts()).json();
    // The first dispatch and its three bounded transport retries, each its own
    // unpriced receipt; none of them is a repair.
    expect(
      doc.attempts.map((a: { outcome: string; transport_retry: number; attempt: string }) => [
        a.outcome,
        a.transport_retry,
        a.attempt,
      ]),
    ).toEqual([
      ["TRANSPORT_ERROR", 0, "initial"],
      ["TRANSPORT_ERROR", 1, "initial"],
      ["TRANSPORT_ERROR", 2, "initial"],
      ["TRANSPORT_ERROR", 3, "initial"],
    ]);
    expect(doc.attempts[0]).toMatchObject({ outcome: "TRANSPORT_ERROR", cost_usd: null });
    expect(doc.unpriced_attempt_count).toBe(4);
    expect(doc.spend_usd).toBe(0);
  });

  it("maps a transient provider status (429) that outlasts its retries to 502", async () => {
    const transport = vi.fn().mockResolvedValue(new Response("slow down", { status: 429 }));
    scenario.run = async ({ recorder }) => {
      await blueprintCall(llmWith(transport), recorder, `seo-content-blueprint:batch-1:${BUILD}`);
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: "DEEPSEEK_TRANSPORT_ERROR", batch: "batch-1" });
    expect(res.json().retryable).toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it.each([401, 403])(
    "maps a refused provider credential (HTTP %i) to a non-retryable 500 DEEPSEEK_PROVIDER_AUTH_FAILED with no credential text",
    async (status) => {
      const transport = vi.fn().mockResolvedValue(
        // The provider's own body echoes part of the key; it is never relayed.
        new Response(
          JSON.stringify({ error: { message: `Authentication Fails: key ${SECRET_KEY}` } }),
          { status },
        ),
      );
      scenario.run = async ({ recorder }) => {
        await blueprintCall(llmWith(transport), recorder, `seo-content-blueprint:batch-1:${BUILD}`);
        throw new Error("unreachable");
      };
      const res = await postBlueprint();
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({
        error: "DEEPSEEK_PROVIDER_AUTH_FAILED",
        provider_fault: "credential",
        retryable: false,
        operation: "SEO_CONTENT_BLUEPRINT",
        batch: "batch-1",
      });
      expect(res.json().message).toContain(`DeepSeek HTTP ${status}`);
      // The key was sent to the provider, and only to the provider.
      const sent = transport.mock.calls[0]?.[1] as { headers: Record<string, string> };
      expect(sent.headers.Authorization).toBe(`Bearer ${SECRET_KEY}`);
      // A refused credential is not retried: one dispatch.
      expect(transport).toHaveBeenCalledTimes(1);
      const evidence = await attempts();
      expectNoCredential(res.body, evidence.body);
      expect(evidence.json().leg_failures).toMatchObject([
        { leg: "seo_content_blueprint", code: "DEEPSEEK_PROVIDER_AUTH_FAILED" },
      ]);
    },
  );

  it("maps another permanent provider status (HTTP 400) to a non-retryable 500, not 502", async () => {
    const transport = vi.fn().mockResolvedValue(new Response("bad request", { status: 400 }));
    scenario.run = async ({ recorder }) => {
      await blueprintCall(llmWith(transport), recorder, `seo-content-blueprint:batch-1:${BUILD}`);
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: "DEEPSEEK_TRANSPORT_ERROR",
      provider_fault: "request_refused",
      retryable: false,
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expectNoCredential(res.body);
  });

  it("maps an exhausted DeepSeek balance (HTTP 402) to provider_fault configuration, as for DataForSEO", async () => {
    const transport = vi.fn().mockResolvedValue(new Response("{}", { status: 402 }));
    scenario.run = async ({ recorder }) => {
      await blueprintCall(llmWith(transport), recorder, `seo-content-blueprint:batch-1:${BUILD}`);
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: "DEEPSEEK_TRANSPORT_ERROR",
      provider_fault: "configuration",
      retryable: false,
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expectNoCredential(res.body);
  });

  /** A 200 reply that never says how the generation ended. */
  const withoutFinish = (choices: unknown[]) =>
    new Response(JSON.stringify({ id: "recorded", choices, usage: OK_USAGE }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  it.each([
    ["insufficient_system_resource", 502, "insufficient_system_resource"],
    ["aborted", 502, "aborted"],
    ["a reply without choices", 502, null],
    ["a choice without a finish_reason", 502, null],
    ["length", 422, "length"],
    ["content_filter", 422, "content_filter"],
  ])("answers an unfinished reply (%s) with %i", async (kind, status, finishReason) => {
    const reply = () => {
      if (kind === "a reply without choices") return withoutFinish([]);
      if (kind === "a choice without a finish_reason") {
        return withoutFinish([{ index: 0, message: { role: "assistant", content: '{"ro' } }]);
      }
      return deepSeekReply('{"ro', kind, OK_USAGE);
    };
    const transport = vi.fn().mockImplementation(() => Promise.resolve(reply()));
    scenario.run = async ({ recorder }) => {
      await blueprintCall(llmWith(transport), recorder, `seo-content-blueprint:batch-1:${BUILD}`);
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({
      error: "LLM_OUTPUT_TRUNCATED",
      finish_reason: finishReason,
      completion_tokens: 200,
    });
    // Only a reply that reached the cap says it did.
    const atCap = kind === "length";
    expect(res.json().message.includes("stopped at its 4000-token output cap")).toBe(atCap);
    // The adapter neither retries nor repairs an unfinished reply (ADR-0017).
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("maps a provider that is not configured to a non-retryable 500 PROVIDER_NOT_CONFIGURED", async () => {
    const transport = vi.fn();
    scenario.run = async ({ recorder }) => {
      await blueprintCall(
        llmWith(transport, undefined, {}),
        recorder,
        `seo-content-blueprint:batch-1:${BUILD}`,
      );
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: "PROVIDER_NOT_CONFIGURED",
      provider_fault: "configuration",
      retryable: false,
      batch: "batch-1",
    });
    expect(transport).not.toHaveBeenCalled();
    expectNoCredential(res.body);
  });

  it("maps an invalid provider configuration to a non-retryable 500 DEEPSEEK_PROVIDER_CONFIG_INVALID", async () => {
    const transport = vi.fn();
    scenario.run = async ({ recorder }) => {
      await blueprintCall(
        llmWith(transport, undefined, {
          DEEPSEEK_API_KEY: SECRET_KEY,
          DEEPSEEK_PROVIDER_CONFIG_PATH: join(ledgerDir, "no-such-provider-config.json"),
        }),
        recorder,
        `seo-content-blueprint:batch-1:${BUILD}`,
      );
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: "DEEPSEEK_PROVIDER_CONFIG_INVALID",
      provider_fault: "configuration",
      retryable: false,
    });
    expect(transport).not.toHaveBeenCalled();
    expectNoCredential(res.body);
  });

  it("maps a batch that failed its bounded repair to 422 SEO_CONTENT_BLUEPRINT_BATCH_INVALID with its batch", async () => {
    const transport = vi
      .fn()
      .mockImplementation(() => Promise.resolve(deepSeekReply('{"routes":{}}', "stop", OK_USAGE)));
    scenario.run = async ({ recorder }) => {
      try {
        await blueprintCall(
          llmWith(transport),
          recorder,
          `seo-content-blueprint:batch-3:${BUILD}`,
          () => {
            throw new Error("routes must be an array");
          },
        );
      } catch (error) {
        throw new blueprint.SeoContentBlueprintBatchInvalidError(
          `Batch 3 failed validation after its bounded repair: ${(error as Error).message}`,
        );
      }
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      error: "SEO_CONTENT_BLUEPRINT_BATCH_INVALID",
      operation: "SEO_CONTENT_BLUEPRINT",
      batch: "batch-3",
      attempt: "repair",
    });
    const doc = (await attempts()).json();
    expect(
      doc.attempts.map((a: { attempt: string; outcome: string }) => [a.attempt, a.outcome]),
    ).toEqual([
      ["initial", "SCHEMA_INVALID"],
      ["repair", "SCHEMA_INVALID"],
    ]);
  });

  it("maps a schema failure after the bounded repair to 422 LLM_SCHEMA_INVALID_AFTER_REPAIR, not 500", async () => {
    const transport = vi
      .fn()
      .mockImplementation(() => Promise.resolve(deepSeekReply("{}", "stop", OK_USAGE)));
    scenario.run = async ({ recorder }) => {
      await blueprintCall(
        llmWith(transport),
        recorder,
        `seo-content-blueprint:global-intent:${BUILD}`,
        () => {
          throw new Error("expected array, received object");
        },
      );
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      error: "LLM_SCHEMA_INVALID_AFTER_REPAIR",
      operation: "SEO_CONTENT_BLUEPRINT",
      batch: "global-intent",
      attempt: "repair",
    });
  });
});

describe("build-intelligence — DataForSEO failures answer retryable statuses only when transient", () => {
  const DFS_LOGIN = "dfs-login@example.test";
  const DFS_PASSWORD = "fixture-password";
  const DFS_BASIC = Buffer.from(`${DFS_LOGIN}:${DFS_PASSWORD}`).toString("base64");

  function expectNoDataForSeoCredential(...texts: string[]): void {
    for (const text of texts) {
      expect(text).not.toContain(DFS_LOGIN);
      expect(text).not.toContain(DFS_PASSWORD);
      expect(text).not.toContain(DFS_BASIC);
      expect(text).not.toMatch(/basic |authorization/i);
    }
  }

  /** The error axios raises for a non-2xx reply; its config carries the sent header. */
  function httpFailure(status: number, data: unknown = {}): AxiosError {
    const config = {
      headers: { Authorization: `Basic ${DFS_BASIC}` },
    } as unknown as InternalAxiosRequestConfig;
    return new AxiosError(
      `Request failed with status code ${status}`,
      "ERR_BAD_RESPONSE",
      config,
      {},
      { status, statusText: "", headers: {}, config, data },
    );
  }

  /** Drive the REAL DataForSEO client over a faked axios.post. No network call. */
  function serpScenario(): void {
    scenario.run = async () => {
      await new DataForSeoClient(() => Promise.resolve()).getOrganicSerp({ keyword: "roofing" });
      throw new Error("unreachable");
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([401, 403])(
    "maps a refused DataForSEO login (HTTP %i) to a non-retryable 500 DATAFORSEO_PROVIDER_AUTH_FAILED with no credential text",
    async (status) => {
      const post = vi.spyOn(axios, "post").mockRejectedValue(
        // The provider's own body echoes the login; it is never relayed.
        httpFailure(status, { status_message: `not authorized: ${DFS_LOGIN} / ${DFS_PASSWORD}` }),
      );
      serpScenario();
      const res = await postBlueprint();
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({
        error: "DATAFORSEO_PROVIDER_AUTH_FAILED",
        provider_fault: "credential",
        retryable: false,
      });
      expect(res.json().message).toContain(`status code ${status}`);
      // A refused login is not retried: one billable dispatch.
      expect(post).toHaveBeenCalledTimes(1);
      expectNoDataForSeoCredential(res.body, (await attempts()).body);
    },
  );

  it("maps a login refused in the reply body (top-level status 40100) to the same non-retryable 500", async () => {
    vi.spyOn(axios, "post").mockResolvedValue({
      data: { status_code: 40100, status_message: "You are not authorized." },
    });
    serpScenario();
    const res = await postBlueprint();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: "DATAFORSEO_PROVIDER_AUTH_FAILED",
      provider_fault: "credential",
      retryable: false,
    });
    expectNoDataForSeoCredential(res.body);
  });

  it("maps an account the operator must fix (top-level status 40210) to a non-retryable 500 DATAFORSEO_UNAVAILABLE", async () => {
    vi.spyOn(axios, "post").mockResolvedValue({
      data: { status_code: 40210, status_message: "Insufficient Funds." },
    });
    serpScenario();
    const res = await postBlueprint();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: "DATAFORSEO_UNAVAILABLE",
      provider_fault: "configuration",
      retryable: false,
    });
  });

  it("maps another permanent HTTP refusal (404) to a non-retryable 500 request_refused", async () => {
    const post = vi.spyOn(axios, "post").mockRejectedValue(httpFailure(404));
    serpScenario();
    const res = await postBlueprint();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: "DATAFORSEO_UNAVAILABLE",
      provider_fault: "request_refused",
      retryable: false,
    });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([429, 500, 503])(
    "keeps 502 DATAFORSEO_UNAVAILABLE for a transient provider status (HTTP %i)",
    async (status) => {
      vi.spyOn(axios, "post").mockRejectedValue(httpFailure(status));
      serpScenario();
      const res = await postBlueprint();
      expect(res.statusCode).toBe(502);
      expect(res.json()).toMatchObject({ error: "DATAFORSEO_UNAVAILABLE" });
      expect(res.json().retryable).toBeUndefined();
      expect(res.json().provider_fault).toBeUndefined();
      expectNoDataForSeoCredential(res.body);
    },
  );

  it("keeps 502 DATAFORSEO_UNAVAILABLE for a timeout", async () => {
    const post = vi
      .spyOn(axios, "post")
      .mockRejectedValue(new AxiosError("timeout of 90000ms exceeded", "ECONNABORTED"));
    serpScenario();
    const res = await postBlueprint();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: "DATAFORSEO_UNAVAILABLE" });
    expect(res.json().retryable).toBeUndefined();
    // The client's own bounded transport retry, then the answer.
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("keeps 502 for a transient top-level status (40202 rate limit)", async () => {
    vi.spyOn(axios, "post").mockResolvedValue({
      data: { status_code: 40202, status_message: "Rate limit exceeded." },
    });
    serpScenario();
    const res = await postBlueprint();
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("DATAFORSEO_UNAVAILABLE");
  });

  it("types the errors the mapping reads", () => {
    const auth = new DataForSeoProviderAuthError("refused", { httpStatus: 401 });
    expect(auth).toBeInstanceOf(DataForSeoUnavailableError);
    expect(auth).toMatchObject({ retryable: false, providerFault: "credential", httpStatus: 401 });
    expect(new DataForSeoUnavailableError("connect ETIMEDOUT").retryable).toBe(true);
  });
});

describe("build-intelligence — a failed run is traceable from its response body", () => {
  it("carries run_id in the typed failure body, and provider-attempts resolves by that id and by client/build", async () => {
    const transport = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(deepSeekReply('{"routes":[{"route_id"', "length", TRUNCATED_USAGE)),
      );
    scenario.run = async ({ recorder }) => {
      await blueprintCall(llmWith(transport), recorder, `seo-content-blueprint:batch-1:${BUILD}`);
      throw new Error("unreachable");
    };
    const res = await postBlueprint();
    expect(res.statusCode).toBe(422);
    const body = res.json();
    const runId = runIdFor(CLIENT, BUILD);
    // The run id is in the BODY, not only the header: a caller that keeps only
    // bodies (Website-Bot's build evidence) can still find the attempts.
    expect(body.run_id).toBe(runId);
    expect(body.provider_attempts).toBe(
      `/api/build-intelligence/run-evidence/${encodeURIComponent(runId)}/provider-attempts`,
    );

    const byId = await app.inject({ method: "GET", url: body.provider_attempts, headers: AUTH });
    expect(byId.statusCode).toBe(200);
    expect(byId.json()).toMatchObject({
      run_id: runId,
      attempt_count: 1,
      leg_failures: [{ leg: "seo_content_blueprint", code: "LLM_OUTPUT_TRUNCATED" }],
    });

    // A caller holding only the build id (the canary8 404) can resolve it too.
    const byBuild = await app.inject({
      method: "GET",
      url: `/api/build-intelligence/run-evidence/provider-attempts?client_id=${CLIENT}&build_id=${BUILD}`,
      headers: AUTH,
    });
    expect(byBuild.statusCode).toBe(200);
    expect(byBuild.json()).toEqual(byId.json());
  });

  it("answers an unknown run with 404, never a fabricated document", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/build-intelligence/run-evidence/provider-attempts?client_id=nobody&build_id=none",
      headers: AUTH,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("RUN_EVIDENCE_NOT_FOUND");
  });
});
