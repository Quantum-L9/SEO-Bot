/* L9_META
 * layer: test
 * role: llm_port_unit_test
 * status: active
 */

/**
 * The process port reads LLM_PROFILE_CONFIG_PATH through the validated config
 * gateway (`getConfig()`, registered in #185), not from the raw environment.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  DEEPSEEK_API_KEY: "test-ds-key",
  DEFAULT_CLIENT_MONTHLY_BUDGET: 200,
  DEFAULT_CLIENT_WEEKLY_TARGET: 50,
  DEFAULT_CLIENT_WEEKLY_CEILING: 100,
  GLOBAL_MONTHLY_HARD_CEILING: 2000,
  SURGE_THRESHOLD: 0.8,
  LLM_PROFILE_CONFIG_PATH: undefined as string | undefined,
  DEEPSEEK_PROVIDER_CONFIG_PATH: undefined as string | undefined,
}));
vi.mock("../../src/core/config.js", () => ({ getConfig: () => settings }));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/services/memory.js", () => ({ hydrateSeoContext: async () => "" }));
vi.mock("../../src/core/database/index.js", () => ({ getDb: () => ({}), schema: {} }));

import { createLlmPort } from "../../src/llm/index.js";
import { DEFAULT_LLM_PROFILE_CONFIG } from "../../src/llm/profile-config.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "llm-profile-config-"));
});
afterEach(() => {
  settings.LLM_PROFILE_CONFIG_PATH = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("LLM port configuration gateway", () => {
  it("uses the profile document named by getConfig().LLM_PROFILE_CONFIG_PATH", () => {
    const document = JSON.parse(JSON.stringify(DEFAULT_LLM_PROFILE_CONFIG));
    document.profiles["link-prospecting"].model = "deepseek-flash";
    const file = path.join(dir, "profiles.json");
    writeFileSync(file, JSON.stringify(document));
    settings.LLM_PROFILE_CONFIG_PATH = file;
    const port = createLlmPort(() => async () => {
      throw new Error("not dispatched in this test");
    });
    expect(port.resolve("link-prospecting").model).toBe("deepseek-flash");
  });

  it("uses the shipped default when the gateway names no path", () => {
    const port = createLlmPort(() => async () => {
      throw new Error("not dispatched in this test");
    });
    expect(port.resolve("link-prospecting").model).toBe(
      DEFAULT_LLM_PROFILE_CONFIG.profiles["link-prospecting"]?.model,
    );
  });

  it("refuses a gateway path that cannot be read, never falling back", () => {
    settings.LLM_PROFILE_CONFIG_PATH = path.join(dir, "missing.json");
    expect(() => createLlmPort()).toThrow(/LLM_PROFILE_CONFIG_PATH names an unreadable file/);
  });
});
