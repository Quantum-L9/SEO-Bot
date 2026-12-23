/* L9_META
 * layer: test
 * role: llm_port_unit_test
 * status: active
 */

/**
 * ADR-0018 adapters with fake transports: the DeepSeek adapter maps a port
 * call onto the shared DeepSeek transport; the router adapter loads the router
 * module only on its first call.
 */

import { describe, expect, it, vi } from "vitest";
import {
  BudgetExhaustedError,
  type DeepSeekChatCall,
  DeepSeekTransportError,
} from "../../src/build-intelligence/deepseek-llm.js";
import { createDeepSeekAdapter } from "../../src/llm/adapters/deepseek.js";
import { createRouterAdapter } from "../../src/llm/adapters/router.js";
import { LlmSpendRefusedError, LlmTransportError } from "../../src/llm/errors.js";
import { dailyCapGate } from "../../src/llm/index.js";
import type { ProviderCall } from "../../src/llm/types.js";
import { LlmOutputTruncatedError } from "../../src/services/llm-parse.js";

const call = (overrides: Partial<ProviderCall> = {}): ProviderCall => ({
  profile: "serp-analysis",
  model: "deepseek-v4-pro",
  parameters: { max_output_tokens: 3000, thinking: "disabled", temperature: 0.2 },
  clientId: "client-1",
  module: "serp-intelligence",
  purpose: "unit",
  systemPrompt: "system",
  userPrompt: "user",
  output: "json",
  maxOutputTokens: 1000,
  attempt: "initial",
  ...overrides,
});

const ok = {
  content: "{}",
  finishReason: "stop",
  promptTokens: 10,
  completionTokens: 2,
  reasoningTokens: 0,
  costUsd: 0.00002,
  incomplete: false,
};

describe("DeepSeek adapter", () => {
  it("sends the configured model, cap, thinking mode, temperature and JSON format", async () => {
    const requests: DeepSeekChatCall[] = [];
    const adapter = createDeepSeekAdapter(async (request) => {
      requests.push(request);
      return ok;
    });
    const reply = await adapter.complete(call());
    expect(requests[0]).toMatchObject({
      operation: "profile:serp-analysis",
      model: "deepseek-v4-pro",
      clientId: "client-1",
      module: "serp-intelligence",
      maxOutputTokens: 1000,
      responseFormat: "json_object",
      thinking: "disabled",
      temperature: 0.2,
      attempt: "initial",
    });
    expect(reply).toMatchObject({ inputTokens: 10, outputTokens: 2, costUsd: 0.00002 });
  });

  it("asks for a text reply when the call is text", async () => {
    const requests: DeepSeekChatCall[] = [];
    const adapter = createDeepSeekAdapter(async (request) => {
      requests.push(request);
      return ok;
    });
    await adapter.complete(call({ output: "text" }));
    expect(requests[0]?.responseFormat).toBeUndefined();
  });

  it("maps the shared transport's typed failures onto the port's", async () => {
    const fail = (error: Error) => createDeepSeekAdapter(async () => Promise.reject(error));
    await expect(
      fail(new DeepSeekTransportError("HTTP 503")).complete(call()),
    ).rejects.toBeInstanceOf(LlmTransportError);
    await expect(
      fail(new BudgetExhaustedError("reservation exceeds DAILY_SPEND_CAP")).complete(call()),
    ).rejects.toBeInstanceOf(LlmSpendRefusedError);
    await expect(fail(new TypeError("fetch failed")).complete(call())).rejects.toBeInstanceOf(
      LlmTransportError,
    );
  });

  it("keeps a cut JSON reply's typed identity", async () => {
    const cut = new LlmOutputTruncatedError({
      operation: "profile:serp-analysis",
      purpose: "unit",
      attempt: "initial",
      maxOutputTokens: 1000,
      outputTokens: 1000,
      finishReason: "length",
      responseLength: 10,
    });
    const adapter = createDeepSeekAdapter(async () => Promise.reject(cut));
    await expect(adapter.complete(call())).rejects.toBe(cut);
  });
});

describe("Router adapter", () => {
  function fakeRouterModule() {
    const constructed: unknown[] = [];
    const execute = vi.fn(
      async (_task: Record<string, unknown>, _system: string, _user: string) => ({
        content: "routed",
        model: "routed-model",
        provider: "openrouter",
        inputTokens: 5,
        outputTokens: 6,
        totalTokens: 11,
        cost: 0.01,
        latencyMs: 1,
        cached: false,
        finishReason: "stop",
      }),
    );
    const initClient = vi.fn(async () => undefined);
    class L9LLMRouter {
      constructor(config: unknown) {
        constructed.push(config);
      }
      execute = execute;
      initClient = initClient;
    }
    const load = vi.fn(async () => ({ L9LLMRouter }) as never);
    return { load, constructed, execute, initClient };
  }

  const options = (load: () => Promise<never>) => ({
    openrouterApiKey: "test-or-key",
    perplexityApiKey: "test-pp-key",
    budget: {
      monthlyBudgetPerClient: 200,
      weeklyTarget: 50,
      weeklyHardCeiling: 100,
      globalMonthlyHardCeiling: 2000,
      surgeThreshold: 0.8,
    },
    providerTimeoutMs: 1000,
    loadRouterModule: load,
  });

  it("does not load or construct the router until a router-mapped call arrives", async () => {
    const fake = fakeRouterModule();
    const adapter = createRouterAdapter(options(fake.load));
    expect(fake.load).not.toHaveBeenCalled();
    expect(fake.constructed).toHaveLength(0);
    const reply = await adapter.complete(
      call({ routerClass: { task_type: "content_generation", complexity: "medium" } }),
    );
    expect(fake.load).toHaveBeenCalledTimes(1);
    expect(fake.constructed).toHaveLength(1);
    expect(fake.initClient).toHaveBeenCalledWith("client-1");
    expect(fake.execute.mock.calls[0]?.[0]).toMatchObject({
      type: "content_generation",
      complexity: "medium",
      expectedOutputTokens: 1000,
      clientId: "client-1",
    });
    expect(reply).toMatchObject({
      content: "routed",
      model: "routed-model",
      costUsd: 0.01,
    });
    await adapter.complete(
      call({ routerClass: { task_type: "content_generation", complexity: "medium" } }),
    );
    expect(fake.constructed).toHaveLength(1);
  });

  it("refuses a call that carries no router class", async () => {
    const fake = fakeRouterModule();
    const adapter = createRouterAdapter(options(fake.load));
    await expect(adapter.complete(call())).rejects.toBeInstanceOf(LlmTransportError);
  });
});

describe("Router adapter: daily cap and cancellation", () => {
  const routerModule = () => {
    const execute = vi.fn(
      async (
        _task: unknown,
        _system: string,
        _user: string,
        _options?: { signal?: AbortSignal },
      ) => ({
        content: "routed",
        model: "routed-model",
        provider: "openrouter",
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        cost: 0.001,
        latencyMs: 1,
        cached: false,
        finishReason: "stop",
      }),
    );
    class L9LLMRouter {
      execute = execute;
      initClient = vi.fn(async () => undefined);
    }
    return { execute, load: async () => ({ L9LLMRouter }) as never };
  };
  const routed = call({ routerClass: { task_type: "content_generation", complexity: "medium" } });
  const baseOptions = {
    openrouterApiKey: "test-or-key",
    perplexityApiKey: "test-pp-key",
    budget: {
      monthlyBudgetPerClient: 200,
      weeklyTarget: 50,
      weeklyHardCeiling: 100,
      globalMonthlyHardCeiling: 2000,
      surgeThreshold: 0.8,
    },
    providerTimeoutMs: 1000,
  };

  it("refuses before dispatch once today's spend reaches DAILY_SPEND_CAP", async () => {
    const fake = routerModule();
    const adapter = createRouterAdapter({
      ...baseOptions,
      loadRouterModule: fake.load,
      beforeDispatch: dailyCapGate(5, async () => 5),
    });
    await expect(adapter.complete(routed)).rejects.toBeInstanceOf(LlmSpendRefusedError);
    expect(fake.execute).not.toHaveBeenCalled();
  });

  it("refuses when today's spend cannot be read, rather than send uncapped", async () => {
    const gate = dailyCapGate(5, async () => {
      throw new Error("database unavailable");
    });
    await expect(gate("client-1")).rejects.toMatchObject({ code: "LLM_SPEND_REFUSED" });
  });

  it("passes with no cap or one not reached", async () => {
    await expect(dailyCapGate(undefined, async () => 1e9)("c")).resolves.toBeUndefined();
    await expect(dailyCapGate(5, async () => 4.99)("c")).resolves.toBeUndefined();
  });

  it("refuses everything at a cap of 0, without reading today's spend", async () => {
    const spend = vi.fn(async () => 0);
    await expect(dailyCapGate(0, spend)("c")).rejects.toMatchObject({ code: "LLM_SPEND_REFUSED" });
    expect(spend).not.toHaveBeenCalled();
  });

  it("forwards the caller's abort signal to the router", async () => {
    const fake = routerModule();
    const adapter = createRouterAdapter({ ...baseOptions, loadRouterModule: fake.load });
    const controller = new AbortController();
    await adapter.complete({ ...routed, signal: controller.signal });
    expect(fake.execute.mock.calls[0]?.[3]).toEqual({ signal: controller.signal });
  });
});

describe("DeepSeek adapter: billed cut replies and cancellation", () => {
  it("returns a cut reply as incomplete so the port can record its usage", async () => {
    const adapter = createDeepSeekAdapter(async () => ({
      ...ok,
      finishReason: "length",
      incomplete: true,
    }));
    const reply = await adapter.complete(call());
    expect(reply).toMatchObject({ incomplete: true, outputTokens: 2, costUsd: 0.00002 });
  });

  it("forwards the caller's abort signal", async () => {
    const requests: DeepSeekChatCall[] = [];
    const adapter = createDeepSeekAdapter(async (request) => {
      requests.push(request);
      return ok;
    });
    const controller = new AbortController();
    await adapter.complete({ ...call(), signal: controller.signal });
    expect(requests[0]?.signal).toBe(controller.signal);
  });
});
