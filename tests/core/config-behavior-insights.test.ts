/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

/** BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED buys LLM calls, so only a clear yes turns it on. */

import { afterEach, describe, expect, it, vi } from "vitest";

const BASE_ENV: Record<string, string> = {
  DATABASE_URL: "postgres://user:pw@localhost:5432/seo",
  REDIS_URL: "redis://localhost:6379",
  POSTHOG_API_URL: "https://posthog.example",
  POSTHOG_PERSONAL_API_KEY: "phx_test",
  DATAFORSEO_LOGIN: "login",
  DATAFORSEO_PASSWORD: "password",
  PAGESPEED_API_KEY: "psi",
  L9_MEMORY_MODE: "disabled",
};
const originalEnv = process.env;

/** loadConfig exits on a bad value, so the exit is stubbed. */
async function load(value?: string): Promise<boolean> {
  vi.resetModules();
  process.env = { ...BASE_ENV, NODE_ENV: "test" };
  if (value !== undefined) process.env.BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED = value;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("exit");
  }) as never);
  const { loadConfig } = await import("../../src/core/config.js");
  return loadConfig().BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED;
}

afterEach(() => {
  process.env = originalEnv;
  vi.restoreAllMocks();
});

describe("BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["0", false],
    ["true", true],
    ["1", true],
  ])("%j means %s", async (value, expected) => {
    expect(await load(value)).toBe(expected);
  });

  it("refuses to start on anything else", async () => {
    await expect(load("yes please")).rejects.toThrow("exit");
  });
});
