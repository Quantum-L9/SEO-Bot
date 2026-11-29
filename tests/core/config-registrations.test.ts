/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

/**
 * Settings other lanes read, registered in the config gateway so they are
 * validated at boot and documented in .env.example: the semantic-judge
 * enforcement mode (SB-2b) and the two optional JSON-override paths (SB-1's
 * DeepSeek provider map, SB-3b's LLM task profiles).
 *
 * loadConfig calls process.exit(1) on a validation failure, so a refusal is
 * observed through a stubbed exit rather than by crashing the test worker.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const BASE_ENV: Record<string, string> = {
  // No userinfo: nothing credential-shaped is committed.
  DATABASE_URL: "postgres://localhost:5432/seo",
  REDIS_URL: "redis://localhost:6379",
  POSTHOG_API_URL: "https://posthog.example",
  POSTHOG_PERSONAL_API_KEY: "phx_test",
  DATAFORSEO_LOGIN: "login",
  DATAFORSEO_PASSWORD: "password",
  PAGESPEED_API_KEY: "psi",
  L9_MEMORY_MODE: "disabled",
};

const originalEnv = process.env;

afterEach(() => {
  process.env = originalEnv;
});

async function loadWith(env: Record<string, string>) {
  vi.resetModules();
  process.env = { ...BASE_ENV, ...env } as NodeJS.ProcessEnv;
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
  const errors: string[] = [];
  const consoleError = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  try {
    const { loadConfig } = await import("../../src/core/config.js");
    return { config: loadConfig(), errors };
  } catch (error) {
    if (!String(error).includes("process.exit")) throw error;
    return { config: null, errors };
  } finally {
    exit.mockRestore();
    consoleError.mockRestore();
  }
}

describe("SEO_BOT_JUDGE_ENFORCEMENT", () => {
  it("defaults to advisory, also when blank", async () => {
    expect((await loadWith({})).config?.SEO_BOT_JUDGE_ENFORCEMENT).toBe("advisory");
    expect(
      (await loadWith({ SEO_BOT_JUDGE_ENFORCEMENT: "" })).config?.SEO_BOT_JUDGE_ENFORCEMENT,
    ).toBe("advisory");
  });

  it("accepts blocking", async () => {
    const { config } = await loadWith({ SEO_BOT_JUDGE_ENFORCEMENT: "blocking" });
    expect(config?.SEO_BOT_JUDGE_ENFORCEMENT).toBe("blocking");
  });

  it("refuses any other value at boot, naming the variable", async () => {
    const { config, errors } = await loadWith({ SEO_BOT_JUDGE_ENFORCEMENT: "strict" });
    expect(config).toBeNull();
    expect(errors.join("\n")).toContain("SEO_BOT_JUDGE_ENFORCEMENT");
  });
});

describe("optional JSON-override paths", () => {
  it("are absent by default and when blank", async () => {
    const { config } = await loadWith({
      DEEPSEEK_PROVIDER_CONFIG_PATH: "",
      LLM_PROFILE_CONFIG_PATH: " ",
    });
    expect(config?.DEEPSEEK_PROVIDER_CONFIG_PATH).toBeUndefined();
    expect(config?.LLM_PROFILE_CONFIG_PATH).toBeUndefined();
  });

  it("carry a configured path through unchanged", async () => {
    const { config } = await loadWith({
      DEEPSEEK_PROVIDER_CONFIG_PATH: "/etc/l9/seo-bot/deepseek-provider.json",
      LLM_PROFILE_CONFIG_PATH: "/etc/l9/seo-bot/llm-profiles.json",
    });
    expect(config?.DEEPSEEK_PROVIDER_CONFIG_PATH).toBe("/etc/l9/seo-bot/deepseek-provider.json");
    expect(config?.LLM_PROFILE_CONFIG_PATH).toBe("/etc/l9/seo-bot/llm-profiles.json");
  });
});
