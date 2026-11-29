/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { isSecureEndpoint } from "../../src/core/secrets-plane.js";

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

/** Validate config in a fresh module graph; returns the reported issue lines. */
async function issuesFor(env: Record<string, string>): Promise<string[] | null> {
  vi.resetModules();
  process.env = { ...BASE_ENV, ...env } as NodeJS.ProcessEnv;
  const errors: string[] = [];
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
  const consoleError = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  try {
    const { loadConfig } = await import("../../src/core/config.js");
    loadConfig();
    return null;
  } catch {
    return errors;
  } finally {
    exit.mockRestore();
    consoleError.mockRestore();
  }
}

describe("secret-bearing endpoints are https", () => {
  it("classifies endpoints", () => {
    expect(isSecureEndpoint("https://api.deepseek.com")).toBe(true);
    expect(isSecureEndpoint("http://api.deepseek.com")).toBe(false);
    expect(isSecureEndpoint("http://127.0.0.1:8100")).toBe(false);
    expect(isSecureEndpoint("http://127.0.0.1:8100", true)).toBe(true);
    expect(isSecureEndpoint("http://localhost:8100", true)).toBe(true);
    expect(isSecureEndpoint("http://[::1]:8100", true)).toBe(true);
    expect(isSecureEndpoint("http://memory.internal:8100", true)).toBe(false);
    expect(isSecureEndpoint("not a url")).toBe(false);
  });

  it("refuses plain-http DEEPSEEK_BASE_URL and INFISICAL_SITE_URL", async () => {
    const deepseek = await issuesFor({ DEEPSEEK_BASE_URL: "http://api.deepseek.com" });
    expect(deepseek?.join("\n")).toMatch(/DEEPSEEK_BASE_URL: must be an https URL/);
    const infisical = await issuesFor({ INFISICAL_SITE_URL: "http://vault.example" });
    expect(infisical?.join("\n")).toMatch(/INFISICAL_SITE_URL: must be an https URL/);
  });

  it("refuses a non-loopback plain-http L9_MEMORY_URL and accepts a loopback one", async () => {
    const remote = await issuesFor({ L9_MEMORY_URL: "http://memory.example:8100" });
    expect(remote?.join("\n")).toMatch(/L9_MEMORY_URL: must be https unless/);
    expect(await issuesFor({ L9_MEMORY_URL: "http://127.0.0.1:8100" })).toBeNull();
    expect(await issuesFor({ L9_MEMORY_URL: "https://memory.example" })).toBeNull();
  });
});
