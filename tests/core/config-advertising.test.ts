/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

/** ADR-0029: Advertising-Bot has a key of its own, or none. A shared one would open its caller's. */

import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSecretRef } from "../../src/services/secret-ref.js";

const KEY = "advertising ".repeat(3);
const ENV = {
  DATABASE_URL: "postgres://user:pw@localhost:5432/seo",
  REDIS_URL: "redis://localhost:6379",
  POSTHOG_API_URL: "https://posthog.example",
  POSTHOG_PERSONAL_API_KEY: "x",
  DATAFORSEO_LOGIN: "x",
  DATAFORSEO_PASSWORD: "x",
  PAGESPEED_API_KEY: "x",
  OPENROUTER_API_KEY: "x",
  PERPLEXITY_API_KEY: "x",
  L9_MEMORY_MODE: "disabled",
};

/** The loaded config, or what startup printed before it refused. */
async function load(env: Record<string, string>) {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
  for (const [name, value] of Object.entries({ ...ENV, ...env })) vi.stubEnv(name, value);
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  const printed = vi.spyOn(console, "error").mockImplementation(() => {});
  const { loadConfig } = await import("../../src/core/config.js");
  try {
    return { config: loadConfig(), printed: "" };
  } catch {
    return { config: null, printed: printed.mock.calls.flat().join("\n") };
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ADVERTISING_BOT_API_KEY", () => {
  it("is optional, and blank means unset", async () => {
    expect((await load({ ADVERTISING_BOT_API_KEY: KEY })).config?.ADVERTISING_BOT_API_KEY).toBe(
      KEY,
    );
    const blank = await load({ ADVERTISING_BOT_API_KEY: "" });
    expect(blank.config).not.toBeNull();
    expect(blank.config?.ADVERTISING_BOT_API_KEY).toBeUndefined();
  });

  it.each(["SEO_BOT_API_KEY", "OPERATOR_API_KEY", "REPORTING_AGENT_API_KEY"])(
    "refuses to start when it equals %s, and prints neither",
    async (other) => {
      const { config, printed } = await load({ ADVERTISING_BOT_API_KEY: KEY, [other]: KEY });
      expect(config).toBeNull();
      expect(printed).toContain("ADVERTISING_BOT_API_KEY");
      expect(printed).toContain(other);
      expect(printed).not.toContain(KEY);
    },
  );

  it("refuses to start when it is short", async () => {
    expect((await load({ ADVERTISING_BOT_API_KEY: "short" })).config).toBeNull();
  });

  it("is never handed to a client's site as a credential", () => {
    const env = {
      ADVERTISING_BOT_API_KEY: KEY,
      SITE_CREDENTIAL_ENV_NAMES: "ADVERTISING_BOT_API_KEY",
    };
    let resolved: unknown;
    try {
      resolved = resolveSecretRef("env://ADVERTISING_BOT_API_KEY", env as NodeJS.ProcessEnv);
    } catch (error) {
      resolved = String(error);
    }
    expect(JSON.stringify(resolved) ?? "").not.toContain(KEY);
  });
});
