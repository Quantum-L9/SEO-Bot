/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

/** In production the bot does not start without a site's daily and monthly spending limit. */

import { afterEach, describe, expect, it, vi } from "vitest";

const BASE_ENV: Record<string, string> = {
  DATABASE_URL: "postgres://localhost:5432/seo",
  REDIS_URL: "redis://localhost:6379",
  POSTHOG_API_URL: "https://posthog.example",
  POSTHOG_PERSONAL_API_KEY: "phx_test",
  DATAFORSEO_LOGIN: "login",
  DATAFORSEO_PASSWORD: "password",
  PAGESPEED_API_KEY: "psi",
  L9_MEMORY_MODE: "disabled",
  NODE_ENV: "production",
  DAILY_SPEND_CAP: "1",
  DEFAULT_CLIENT_MONTHLY_BUDGET: "20",
};
const originalEnv = process.env;

/** The configuration, or what startup printed before it exited. */
async function start(env: Record<string, string | undefined>) {
  vi.resetModules();
  const set = Object.entries({ ...BASE_ENV, ...env }).filter(([, value]) => value !== undefined);
  process.env = Object.fromEntries(set) as NodeJS.ProcessEnv;
  const printed: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line) => void printed.push(String(line)));
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}: ${printed.join("\n")}`);
  });
  const { loadConfig } = await import("../../src/core/config.js");
  return loadConfig();
}

afterEach(() => {
  vi.restoreAllMocks();
  process.env = originalEnv;
  vi.resetModules();
});

describe("spending limits in production", () => {
  it("starts with both limits, and with the daily one at 0 (paid calls off)", async () => {
    expect(await start({})).toMatchObject({
      DAILY_SPEND_CAP: 1,
      DEFAULT_CLIENT_MONTHLY_BUDGET: 20,
    });
    expect((await start({ DAILY_SPEND_CAP: "0" })).DAILY_SPEND_CAP).toBe(0);
  });

  for (const limit of ["DAILY_SPEND_CAP", "DEFAULT_CLIENT_MONTHLY_BUDGET"]) {
    for (const value of [undefined, "", "  ", "one", "-1", "Infinity", "NaN"]) {
      it(`does not start with ${limit}=${value === undefined ? "(unset)" : `"${value}"`}`, async () => {
        await expect(start({ [limit]: value })).rejects.toThrow(
          new RegExp(`exit 1: [\\s\\S]*${limit}: `),
        );
      });
    }
  }

  it("still starts without them outside production", async () => {
    const config = await start({
      NODE_ENV: "development",
      DAILY_SPEND_CAP: undefined,
      DEFAULT_CLIENT_MONTHLY_BUDGET: undefined,
    });
    expect(config.DAILY_SPEND_CAP).toBeUndefined();
  });
});
