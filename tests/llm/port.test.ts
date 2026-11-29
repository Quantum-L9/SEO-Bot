/* L9_META
 * layer: test
 * role: llm_port_unit_test
 * status: active
 */

/**
 * ADR-0018: the LLM port resolves a task profile to a provider and model from
 * configuration and fails closed on anything it cannot resolve. Fake adapters
 * only; nothing here reaches a provider.
 */

import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DEEPSEEK_PROVIDER_CONFIG,
  pricingFor,
} from "../../src/build-intelligence/deepseek-provider-config.js";
import {
  LlmModelNotConfiguredError,
  LlmProfileUnknownError,
  LlmProviderNotConfiguredError,
  LlmTransportError,
} from "../../src/llm/errors.js";
import { LlmPort, type LlmPortDependencies } from "../../src/llm/port.js";
import {
  DEFAULT_LLM_PROFILE_CONFIG,
  type LlmProfileConfig,
  parseLlmProfileConfig,
} from "../../src/llm/profile-config.js";
import { LLM_PROFILES, type LlmProfileId } from "../../src/llm/profiles.js";
import type { LlmProviderAdapter, ProviderCall, ProviderReply } from "../../src/llm/types.js";
import { LlmOutputTruncatedError } from "../../src/services/llm-parse.js";

/** DeepSeek pricing from the one pricing source the port reads. */
const deepseekPricing = (model: string) => pricingFor(DEFAULT_DEEPSEEK_PROVIDER_CONFIG, model);

function reply(overrides: Partial<ProviderReply> = {}): ProviderReply {
  return {
    content: '{"ok":true}',
    model: "",
    finishReason: "stop",
    inputTokens: 100,
    outputTokens: 20,
    reasoningTokens: 0,
    costUsd: 0.0002,
    ...overrides,
  };
}

function fakeAdapter(
  provider: "deepseek" | "router",
  replies: Array<ProviderReply | Error> = [reply()],
): LlmProviderAdapter & { calls: ProviderCall[] } {
  const calls: ProviderCall[] = [];
  let index = 0;
  return {
    provider,
    calls,
    async complete(call) {
      calls.push(call);
      const next = replies[Math.min(index, replies.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      return next as ProviderReply;
    },
  };
}

function clone(config: LlmProfileConfig): LlmProfileConfig {
  return JSON.parse(JSON.stringify(config)) as LlmProfileConfig;
}

function withProfile(
  profile: LlmProfileId,
  entry: LlmProfileConfig["profiles"][string],
  router?: NonNullable<LlmProfileConfig["providers"]["router"]>,
): LlmProfileConfig {
  const config = clone(DEFAULT_LLM_PROFILE_CONFIG);
  config.profiles[profile] = entry;
  if (router) config.providers.router = router;
  return parseLlmProfileConfig(config);
}

function port(overrides: Partial<LlmPortDependencies> = {}) {
  const deepseek = fakeAdapter("deepseek");
  const deps: LlmPortDependencies = {
    config: DEFAULT_LLM_PROFILE_CONFIG,
    deepseekPricing,
    adapters: async () => deepseek,
    ...overrides,
  };
  return { port: new LlmPort(deps), deepseek };
}

const request = (profile: LlmProfileId = "serp-analysis") => ({
  profile,
  clientId: "client-1",
  module: "serp-intelligence",
  purpose: "unit",
  systemPrompt: "system",
  userPrompt: "user",
  output: "text" as const,
});

describe("LLM port: profile resolution", () => {
  it("ships a DeepSeek mapping for every profile, each priced by the DeepSeek configuration", () => {
    for (const profile of LLM_PROFILES) {
      const entry = DEFAULT_LLM_PROFILE_CONFIG.profiles[profile];
      expect(entry?.provider).toBe("deepseek");
      expect(deepseekPricing(entry?.model ?? "")).not.toBeNull();
    }
  });

  it("sends the configured model for each profile", async () => {
    for (const profile of LLM_PROFILES) {
      const { port: p, deepseek } = port();
      await p.complete(request(profile));
      expect(deepseek.calls[0]?.model).toBe(DEFAULT_LLM_PROFILE_CONFIG.profiles[profile]?.model);
      expect(deepseek.calls[0]?.profile).toBe(profile);
    }
  });

  it("changing a profile's model in configuration changes the model sent, with no code change", async () => {
    const config = withProfile("link-prospecting", {
      provider: "deepseek",
      model: "deepseek-flash",
      parameters: { max_output_tokens: 3000, thinking: "disabled" },
    });
    const { port: p, deepseek } = port({ config });
    await p.complete(request("link-prospecting"));
    expect(deepseek.calls[0]?.model).toBe("deepseek-flash");
  });

  it("refuses an unknown profile before any dispatch", async () => {
    const { port: p, deepseek } = port();
    await expect(
      p.complete({ ...request(), profile: "made-up" as LlmProfileId }),
    ).rejects.toBeInstanceOf(LlmProfileUnknownError);
    expect(deepseek.calls).toHaveLength(0);
  });

  it("refuses a model with no configured pricing before any dispatch", async () => {
    const config = withProfile("serp-analysis", {
      provider: "deepseek",
      model: "deepseek-unpriced",
      parameters: { max_output_tokens: 3000 },
    });
    const { port: p, deepseek } = port({ config });
    const error = await p.complete(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmModelNotConfiguredError);
    expect((error as LlmModelNotConfiguredError).code).toBe("LLM_MODEL_NOT_CONFIGURED");
    expect(deepseek.calls).toHaveLength(0);
  });

  it("refuses a router profile whose capability class is not declared", async () => {
    const config = withProfile("aeo-content", {
      provider: "router",
      model: "undeclared-class",
      parameters: { max_output_tokens: 1000 },
    });
    const { port: p } = port({ config });
    await expect(p.complete(request("aeo-content"))).rejects.toBeInstanceOf(
      LlmModelNotConfiguredError,
    );
  });

  it("dispatches a router-mapped profile through the router adapter", async () => {
    const config = withProfile(
      "aeo-content",
      { provider: "router", model: "content-medium", parameters: { max_output_tokens: 1000 } },
      { models: { "content-medium": { task_type: "content_generation", complexity: "medium" } } },
    );
    const deepseek = fakeAdapter("deepseek");
    const router = fakeAdapter("router", [reply({ costUsd: 0.004, model: "routed-x" })]);
    const p = new LlmPort({
      config,
      deepseekPricing,
      adapters: async (provider) => (provider === "router" ? router : deepseek),
    });
    const response = await p.complete(request("aeo-content"));
    expect(router.calls).toHaveLength(1);
    expect(router.calls[0]?.routerClass).toEqual({
      task_type: "content_generation",
      complexity: "medium",
    });
    expect(deepseek.calls).toHaveLength(0);
    expect(response).toMatchObject({ provider: "router", model: "routed-x", costUsd: 0.004 });
  });

  it("rejects a configuration that leaves a profile unmapped", () => {
    const config = clone(DEFAULT_LLM_PROFILE_CONFIG) as unknown as {
      profiles: Record<string, unknown>;
    };
    delete config.profiles["plan-synthesis"];
    expect(() => parseLlmProfileConfig(config)).toThrow(/missing: plan-synthesis/);
  });

  it("propagates a not-configured provider before any dispatch", async () => {
    const { port: p } = port({
      adapters: async (_provider, profile) => {
        throw new LlmProviderNotConfiguredError("deepseek", "DEEPSEEK_API_KEY", profile);
      },
    });
    await expect(p.complete(request())).rejects.toMatchObject({
      code: "LLM_PROVIDER_NOT_CONFIGURED",
      key: "DEEPSEEK_API_KEY",
    });
  });
});

describe("LLM port: usage rows and memory", () => {
  it("writes one usage row with the provider's cost", async () => {
    const recordUsage = vi.fn(async () => undefined);
    const { port: p } = port({ recordUsage });
    await p.complete({ ...request(), usageTier: "fast" });
    expect(recordUsage).toHaveBeenCalledWith({
      clientId: "client-1",
      module: "serp-intelligence",
      tier: "fast",
      purpose: "[serp-intelligence] unit",
      inputTokens: 100,
      outputTokens: 20,
      cost: 0.0002,
    });
  });

  it("records an unreported DeepSeek charge at its upper bound, never as free", async () => {
    const recordUsage = vi.fn(async (_row: { cost: number }) => undefined);
    const adapter = fakeAdapter("deepseek", [
      reply({ costUsd: null, inputTokens: null, outputTokens: null }),
    ]);
    const { port: p } = port({ recordUsage, adapters: async () => adapter });
    await p.complete({ ...request(), maxOutputTokens: 1000 });
    const pricing = deepseekPricing("deepseek-v4-pro");
    const bytes = Buffer.byteLength("system") + Buffer.byteLength("user");
    const bound =
      ((pricing?.input_per_mtok ?? 0) * bytes + (pricing?.output_per_mtok ?? 0) * 1000) / 1_000_000;
    expect(recordUsage.mock.calls[0]?.[0].cost).toBeCloseTo(bound, 12);
  });

  it("keeps a completed call when its usage row cannot be written", async () => {
    const warn = vi.fn();
    const recordUsage = vi.fn(async () => {
      throw new Error("database unavailable");
    });
    const { port: p, deepseek } = port({ recordUsage, warn });
    const response = await p.complete(request());
    expect(response.content).toBe('{"ok":true}');
    expect(deepseek.calls).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("could not be written"),
      expect.objectContaining({ error: "database unavailable" }),
    );
  });

  it("reports a provider cost it was not given instead of passing it off silently", async () => {
    const config = withProfile(
      "aeo-content",
      { provider: "router", model: "content-medium", parameters: { max_output_tokens: 1000 } },
      { models: { "content-medium": { task_type: "content_generation", complexity: "medium" } } },
    );
    const warn = vi.fn();
    const router = fakeAdapter("router", [reply({ costUsd: null })]);
    const p = new LlmPort({
      config,
      deepseekPricing,
      adapters: async () => router,
      recordUsage: async () => undefined,
      warn,
    });
    const response = await p.complete(request("aeo-content"));
    expect(response.costUsd).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("cost not reported"),
      expect.objectContaining({ provider: "router" }),
    );
  });

  it("appends memory context to the system prompt", async () => {
    const { port: p, deepseek } = port({ hydrateMemory: async () => "\n[memory]" });
    await p.complete(request());
    expect(deepseek.calls[0]?.systemPrompt).toBe("system\n[memory]");
  });

  it("rejects an output cap above the ceiling before dispatch", async () => {
    const { port: p, deepseek } = port();
    await expect(p.complete({ ...request(), maxOutputTokens: 16_001 })).rejects.toBeInstanceOf(
      RangeError,
    );
    expect(deepseek.calls).toHaveLength(0);
  });
});

describe("LLM port: JSON replies", () => {
  it("does not repair by default", async () => {
    const adapter = fakeAdapter("deepseek", [reply({ content: "not json" })]);
    const { port: p } = port({ adapters: async () => adapter });
    await expect(
      p.completeJson(request(), { validate: (value) => value as { ok: boolean } }),
    ).rejects.toThrow();
    expect(adapter.calls).toHaveLength(1);
  });

  it("spends at most one bounded repair when asked", async () => {
    const adapter = fakeAdapter("deepseek", [
      reply({ content: "not json" }),
      reply({ content: '{"ok":true}' }),
    ]);
    const { port: p } = port({ adapters: async () => adapter });
    const value = await p.completeJson(request(), {
      validate: (v) => v as { ok: boolean },
      schemaRepairAttempts: 1,
    });
    expect(value.ok).toBe(true);
    expect(adapter.calls).toHaveLength(2);
    expect(adapter.calls[1]?.attempt).toBe("repair");
    expect(adapter.calls[1]?.output).toBe("json");
  });

  it("asks for plain text when the reply may be an array, and still parses it", async () => {
    const adapter = fakeAdapter("deepseek", [reply({ content: "[1,2]" })]);
    const { port: p } = port({ adapters: async () => adapter });
    const value = await p.completeJson(request(), {
      validate: (v) => v as number[],
      replyShape: "any",
    });
    expect(value).toEqual([1, 2]);
    expect(adapter.calls[0]?.output).toBe("text");
  });

  it("fails closed on a cut JSON reply without spending the repair", async () => {
    const adapter = fakeAdapter("deepseek", [
      reply({ content: '{"ok":', finishReason: "length", outputTokens: 3000 }),
    ]);
    const { port: p } = port({ adapters: async () => adapter });
    await expect(
      p.completeJson(request(), { validate: (v) => v, schemaRepairAttempts: 1 }),
    ).rejects.toBeInstanceOf(LlmOutputTruncatedError);
    expect(adapter.calls).toHaveLength(1);
  });

  it("records a billed reply the provider marked incomplete, then refuses it unparsed", async () => {
    const recordUsage = vi.fn(async (_row: { cost: number; outputTokens: number }) => undefined);
    const adapter = fakeAdapter("deepseek", [
      reply({ content: "", finishReason: "missing", outputTokens: 900, incomplete: true }),
    ]);
    const { port: p } = port({ adapters: async () => adapter, recordUsage });
    await expect(
      p.completeJson(request(), { validate: (v) => v, schemaRepairAttempts: 1 }),
    ).rejects.toBeInstanceOf(LlmOutputTruncatedError);
    expect(adapter.calls).toHaveLength(1);
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(recordUsage.mock.calls[0]?.[0].outputTokens).toBe(900);
  });

  it("never repairs a provider fault", async () => {
    const adapter = fakeAdapter("deepseek", [new LlmTransportError("deepseek", "timeout")]);
    const { port: p } = port({ adapters: async () => adapter });
    await expect(
      p.completeJson(request(), { validate: (v) => v, schemaRepairAttempts: 1 }),
    ).rejects.toBeInstanceOf(LlmTransportError);
    expect(adapter.calls).toHaveLength(1);
  });
});
