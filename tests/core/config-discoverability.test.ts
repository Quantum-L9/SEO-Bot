/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

/**
 * Discoverability config defaults (ADR-0020): search submission is dry-run
 * unless SEARCH_SUBMISSION_DRY_RUN is exactly "false", and the contract source
 * and submission credentials are optional at boot.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const BASE_ENV: Record<string, string> = {
  DATABASE_URL: "postgres://localhost:5432/seo",
  REDIS_URL: "redis://localhost:6379",
  POSTHOG_API_URL: "https://posthog.example",
  POSTHOG_PERSONAL_API_KEY: "phx_test",
  DATAFORSEO_LOGIN: "login",
  DATAFORSEO_PASSWORD: "password",
  PAGESPEED_API_KEY: "psi",
  OPENROUTER_API_KEY: "or",
  PERPLEXITY_API_KEY: "px",
  L9_MEMORY_TOKEN: "test-memory-token",
};

const originalEnv = process.env;

async function loadWith(env: Record<string, string>) {
  vi.resetModules();
  process.env = { ...BASE_ENV, ...env } as NodeJS.ProcessEnv;
  const { loadConfig } = await import("../../src/core/config.js");
  return loadConfig();
}

afterEach(() => {
  process.env = originalEnv;
  vi.resetModules();
});

describe("discoverability config", () => {
  it("defaults to dry-run submission, no contract source and no submission credentials", async () => {
    const config = await loadWith({});
    expect(config.SEARCH_SUBMISSION_DRY_RUN).toBe(true);
    expect(config.DISCOVERABILITY_CONTRACT_SOURCE).toBeUndefined();
    expect(config.INDEXNOW_KEY).toBeUndefined();
    expect(config.BING_WEBMASTER_API_KEY).toBeUndefined();
    expect(config.DISCOVERABILITY_MAX_KEYWORDS).toBe(5);
    expect(config.SEARCH_SUBMISSION_MAX_URLS).toBe(100);
  });

  it("alerts on certificate expiry at 21 days and escalates at 7 by default (F-012)", async () => {
    const defaults = await loadWith({});
    expect(defaults.DISCOVERABILITY_CERT_WARN_DAYS).toBe(21);
    expect(defaults.DISCOVERABILITY_CERT_CRITICAL_DAYS).toBe(7);
    const tuned = await loadWith({
      DISCOVERABILITY_CERT_WARN_DAYS: "30",
      DISCOVERABILITY_CERT_CRITICAL_DAYS: "10",
    });
    expect(tuned.DISCOVERABILITY_CERT_WARN_DAYS).toBe(30);
    expect(tuned.DISCOVERABILITY_CERT_CRITICAL_DAYS).toBe(10);
  });

  it.each([
    ["true", true],
    ["FALSE", true],
    ["0", true],
    ["", true],
    ["false", false],
  ])("SEARCH_SUBMISSION_DRY_RUN=%j → dry-run %s", async (value, expected) => {
    const config = await loadWith({ SEARCH_SUBMISSION_DRY_RUN: value });
    expect(config.SEARCH_SUBMISSION_DRY_RUN).toBe(expected);
  });
});
