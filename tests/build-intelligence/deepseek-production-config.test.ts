/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * The production construction path (no injected env) reads the canonical
 * config, whose DEEPSEEK_MODEL has a default of its own. That default must not
 * shadow the provider configuration's `default_model`; only an explicitly set
 * DEEPSEEK_MODEL overrides it. Fake transport only.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    DEEPSEEK_API_KEY: "test-key",
    // The canonical schema's default, present whether or not the env sets it.
    DEEPSEEK_MODEL: process.env.DEEPSEEK_MODEL?.trim() || "deepseek-v4-pro",
    DEEPSEEK_BASE_URL: "https://api.deepseek.com",
    DEFAULT_CLIENT_MONTHLY_BUDGET: 200,
    DEFAULT_CLIENT_WEEKLY_CEILING: 100,
    GLOBAL_MONTHLY_HARD_CEILING: 2000,
    DAILY_SPEND_CAP: undefined,
  }),
}));

const { createDeepSeekBuildIntelligenceLlm, ProviderRequestError } = await import(
  "../../src/build-intelligence/deepseek-llm.js"
);
const { DEEPSEEK_PROVIDER_CONFIG_PATH_ENV, DEFAULT_DEEPSEEK_PROVIDER_CONFIG } = await import(
  "../../src/build-intelligence/deepseek-provider-config.js"
);
const { LlmRunRecorder } = await import("../../src/services/llm-run-recorder.js");

function reply(): Response {
  return new Response(
    JSON.stringify({
      choices: [{ index: 0, message: { content: '{"ok":true}' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deepseek-production-"));
  const configFile = join(dir, "provider.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      ...DEFAULT_DEEPSEEK_PROVIDER_CONFIG,
      default_model: "deepseek-next",
      models: {
        ...DEFAULT_DEEPSEEK_PROVIDER_CONFIG.models,
        "deepseek-next": { input_per_mtok: 2, output_per_mtok: 8 },
      },
    }),
  );
  vi.stubEnv(DEEPSEEK_PROVIDER_CONFIG_PATH_ENV, configFile);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function modelSent(): Promise<string> {
  const transport = vi.fn().mockImplementation(() => Promise.resolve(reply()));
  const llm = createDeepSeekBuildIntelligenceLlm({ transport, ledgerDir: dir });
  await llm.executePolicyJson("CONTENT_VALIDATION", {
    clientId: "client",
    buildId: "build",
    module: "test",
    purpose: "validate",
    systemPrompt: "json",
    userPrompt: "route",
    validate: (value) => value,
    recorder: new LlmRunRecorder("production"),
  });
  return JSON.parse(String((transport.mock.calls[0] as [string, RequestInit])[1].body)).model;
}

describe("DeepSeek production configuration path", () => {
  it("uses the provider configuration's default model when DEEPSEEK_MODEL is not set", async () => {
    vi.stubEnv("DEEPSEEK_MODEL", "");
    expect(await modelSent()).toBe("deepseek-next");
  });

  it("lets an explicitly set DEEPSEEK_MODEL override it", async () => {
    vi.stubEnv("DEEPSEEK_MODEL", "deepseek-flash");
    expect(await modelSent()).toBe("deepseek-flash");
  });

  it("types an invalid provider configuration as a provider failure", () => {
    const invalid = join(dir, "invalid.json");
    writeFileSync(invalid, "{not json");
    vi.stubEnv(DEEPSEEK_PROVIDER_CONFIG_PATH_ENV, invalid);
    let failure: unknown;
    try {
      createDeepSeekBuildIntelligenceLlm({ transport: vi.fn(), ledgerDir: dir });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ProviderRequestError);
    expect((failure as { code: string }).code).toBe("DEEPSEEK_PROVIDER_CONFIG_INVALID");
  });
});
