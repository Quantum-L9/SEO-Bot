import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadInfisicalSecrets = vi.hoisted(() => vi.fn());

vi.mock("@quantum-l9/infisical-config", () => ({
  loadSecrets: loadInfisicalSecrets,
}));

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

import {
  hydrateSecretsIfConfigured,
  InfisicalBootError,
  loadSecrets,
} from "../../src/core/secrets.js";

const BOOTSTRAP_KEYS = [
  "INFISICAL_CLIENT_ID",
  "INFISICAL_CLIENT_SECRET",
  "INFISICAL_PROJECT_ID",
  "INFISICAL_REQUIRED",
] as const;

beforeEach(() => {
  loadInfisicalSecrets.mockReset();
  for (const key of BOOTSTRAP_KEYS) {
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of BOOTSTRAP_KEYS) {
    delete process.env[key];
  }
});

describe("loadSecrets (package adapter)", () => {
  it("delegates with logger and overwrite:false", async () => {
    loadInfisicalSecrets.mockResolvedValue({ loaded: true, injected: 2, source: "infisical" });
    const result = await loadSecrets();
    expect(result).toEqual({ loaded: true, injected: 2, source: "infisical" });
    expect(loadInfisicalSecrets).toHaveBeenCalledTimes(1);
    const arg = loadInfisicalSecrets.mock.calls[0][0];
    expect(arg).toEqual(expect.objectContaining({ logger: expect.any(Object), overwrite: false }));
  });

  it("propagates package failures", async () => {
    loadInfisicalSecrets.mockRejectedValue(new Error("INFISICAL_REQUIRED=true boom"));
    await expect(loadSecrets()).rejects.toThrow(/INFISICAL_REQUIRED/);
  });
});

describe("hydrateSecretsIfConfigured", () => {
  it("reports process_env_only when bootstrap is absent", async () => {
    loadInfisicalSecrets.mockResolvedValue({ loaded: false, injected: 0, source: "none" });
    const meta = await hydrateSecretsIfConfigured();
    expect(meta.bootstrap_present).toBe(false);
    expect(meta.source_mode).toBe("process_env_only");
  });

  it("reports infisical_hydrated when bootstrap present and load succeeds", async () => {
    process.env.INFISICAL_CLIENT_ID = "id";
    process.env.INFISICAL_CLIENT_SECRET = "secret";
    process.env.INFISICAL_PROJECT_ID = "proj";
    loadInfisicalSecrets.mockResolvedValue({ loaded: true, injected: 3, source: "infisical" });
    const meta = await hydrateSecretsIfConfigured();
    expect(meta.bootstrap_present).toBe(true);
    expect(meta.source_mode).toBe("infisical_hydrated");
  });

  it("fails closed with InfisicalBootError when bootstrap is present but nothing loads", async () => {
    process.env.INFISICAL_CLIENT_ID = "id";
    process.env.INFISICAL_CLIENT_SECRET = "secret";
    process.env.INFISICAL_PROJECT_ID = "proj";
    loadInfisicalSecrets.mockResolvedValue({ loaded: false, injected: 0, source: "env" });
    await expect(hydrateSecretsIfConfigured()).rejects.toMatchObject({
      name: "InfisicalBootError",
      code: "INFISICAL_BOOT_FAILED",
      failure: "not_loaded",
    });
  });

  it("asks the loader to fail hard, and does not leak its error text", async () => {
    process.env.INFISICAL_CLIENT_ID = "id";
    process.env.INFISICAL_CLIENT_SECRET = "secret";
    process.env.INFISICAL_PROJECT_ID = "proj";
    loadInfisicalSecrets.mockRejectedValue(
      new Error("401 at https://vault.example/api?token=leaky-value"),
    );
    const error = await hydrateSecretsIfConfigured().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InfisicalBootError);
    expect((error as InfisicalBootError).failure).toBe("load_failed");
    expect((error as Error).message).toMatch(/Infisical/);
    expect((error as Error).message).not.toContain("leaky-value");
    expect(loadInfisicalSecrets.mock.calls[0][0]).toEqual(
      expect.objectContaining({ required: true, overwrite: false }),
    );
  });

  it("fails closed before login when INFISICAL_SITE_URL is plain http", async () => {
    process.env.INFISICAL_CLIENT_ID = "id";
    process.env.INFISICAL_CLIENT_SECRET = "secret";
    process.env.INFISICAL_PROJECT_ID = "proj";
    process.env.INFISICAL_SITE_URL = "http://vault.example";
    try {
      await expect(hydrateSecretsIfConfigured()).rejects.toMatchObject({
        failure: "insecure_site_url",
      });
      expect(loadInfisicalSecrets).not.toHaveBeenCalled();
    } finally {
      delete process.env.INFISICAL_SITE_URL;
    }
  });

  it("fails closed on a partial bootstrap, naming the missing variables", async () => {
    process.env.INFISICAL_CLIENT_ID = "id";
    const error = await hydrateSecretsIfConfigured().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InfisicalBootError);
    expect((error as InfisicalBootError).failure).toBe("bootstrap_incomplete");
    expect((error as Error).message).toContain("INFISICAL_CLIENT_SECRET");
    expect((error as Error).message).toContain("INFISICAL_PROJECT_ID");
    expect(loadInfisicalSecrets).not.toHaveBeenCalled();
  });

  it("fails closed when INFISICAL_REQUIRED is set and the bootstrap is absent", async () => {
    process.env.INFISICAL_REQUIRED = "true";
    const error = await hydrateSecretsIfConfigured().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InfisicalBootError);
    expect((error as InfisicalBootError).failure).toBe("bootstrap_incomplete");
    expect((error as Error).message).toContain("INFISICAL_REQUIRED");
    expect((error as Error).message).toContain("INFISICAL_CLIENT_ID");
    expect(loadInfisicalSecrets).not.toHaveBeenCalled();
  });

  it("keeps the process-env path when INFISICAL_REQUIRED is false or unset", async () => {
    loadInfisicalSecrets.mockResolvedValue({ loaded: false, injected: 0, source: "none" });
    process.env.INFISICAL_REQUIRED = "false";
    const meta = await hydrateSecretsIfConfigured();
    expect(meta.source_mode).toBe("process_env_only");
  });
});
