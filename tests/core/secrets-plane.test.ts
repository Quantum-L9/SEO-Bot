/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyLocalEnvFile,
  infisicalBootstrapConfigured,
  resetSecretsPlaneForTests,
} from "../../src/core/secrets-plane.js";

let dir: string;

beforeEach(() => {
  resetSecretsPlaneForTests();
  dir = mkdtempSync(join(tmpdir(), "secrets-plane-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetSecretsPlaneForTests();
});

function envFile(contents: string): string {
  const path = join(dir, ".env");
  writeFileSync(path, contents);
  return path;
}

describe(".env never shadows the vault", () => {
  it("applies only the INFISICAL_* bootstrap from .env when the bootstrap is present", () => {
    const path = envFile(
      "INFISICAL_CLIENT_ID=id\nINFISICAL_CLIENT_SECRET=s\nINFISICAL_PROJECT_ID=p\n" +
        "DATAFORSEO_PASSWORD=from-file\n",
    );
    const env: NodeJS.ProcessEnv = {};
    const result = applyLocalEnvFile(env, path);
    expect(result.mode).toBe("bootstrap_only");
    expect(env.INFISICAL_CLIENT_ID).toBe("id");
    expect(env.DATAFORSEO_PASSWORD).toBeUndefined();
  });

  it("ignores non-bootstrap .env keys when the bootstrap comes from the process environment", () => {
    const path = envFile("DATAFORSEO_PASSWORD=from-file\n");
    const env: NodeJS.ProcessEnv = { INFISICAL_PROJECT_ID: "p" };
    expect(applyLocalEnvFile(env, path).mode).toBe("bootstrap_only");
    expect(env.DATAFORSEO_PASSWORD).toBeUndefined();
  });

  it("applies .env as before when no bootstrap is set, and never overrides the process", () => {
    const path = envFile("DATAFORSEO_PASSWORD=from-file\nBOT_PORT=1\n");
    const env: NodeJS.ProcessEnv = { BOT_PORT: "3100" };
    expect(applyLocalEnvFile(env, path).mode).toBe("all");
    expect(env.DATAFORSEO_PASSWORD).toBe("from-file");
    expect(env.BOT_PORT).toBe("3100");
  });

  it("is a no-op with no file", () => {
    expect(applyLocalEnvFile({}, join(dir, "absent.env"))).toEqual({
      file_present: false,
      mode: "none",
      applied: 0,
    });
  });

  it("treats a blank bootstrap variable as unset", () => {
    expect(infisicalBootstrapConfigured({ INFISICAL_CLIENT_ID: " " })).toBe(false);
    expect(infisicalBootstrapConfigured({ INFISICAL_CLIENT_ID: "id" })).toBe(true);
  });
});
