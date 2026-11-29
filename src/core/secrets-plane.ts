/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Dependency-free state of the secrets plane, shared by the boot sequence
 * (`boot.ts`), the Infisical adapter (`secrets.ts`) and the configuration
 * loader (`config.ts`) without an import cycle.
 *
 * Two rules live here:
 *
 *  1. The local `.env` file never shadows the vault. When the Infisical
 *     bootstrap is present (in the process environment or in `.env`), only
 *     the `INFISICAL_*` bootstrap variables are taken from `.env`; every
 *     other value must come from the real process environment or Infisical.
 *     Without a bootstrap, `.env` is applied as before (local development):
 *     a variable already set in the process environment always wins.
 *
 *  2. No configuration snapshot exists before hydration. While the bootstrap
 *     is present and the plane has not been marked ready, `loadConfig()`
 *     refuses with `ConfigBeforeHydrationError` instead of validating (and
 *     caching) an environment that does not hold the vault's values yet.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as dotenv from "dotenv";

export const INFISICAL_BOOTSTRAP_KEYS = [
  "INFISICAL_CLIENT_ID",
  "INFISICAL_CLIENT_SECRET",
  "INFISICAL_PROJECT_ID",
] as const;

function isSet(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}

/** True when ANY Infisical bootstrap variable is set in `env`. */
export function infisicalBootstrapConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return INFISICAL_BOOTSTRAP_KEYS.some((key) => isSet(env[key]));
}

/**
 * A secret-bearing endpoint must be https. `allowLoopback` admits plain http
 * only to this host (a sidecar on 127.0.0.1 / localhost / ::1), where the
 * traffic never leaves the machine.
 */
export function isSecureEndpoint(value: string, allowLoopback = false): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    return (
      allowLoopback &&
      url.protocol === "http:" &&
      (host === "127.0.0.1" || host === "localhost" || host === "::1")
    );
  } catch {
    return false;
  }
}

let _localEnvApplied = false;
let _secretsPlaneReady = false;

export type LocalEnvFileResult = {
  file_present: boolean;
  /** `all`: no bootstrap, every unset key applied. `bootstrap_only`: vault mode. */
  mode: "none" | "all" | "bootstrap_only";
  applied: number;
};

/**
 * Apply `.env` under the vault-first rule above. Idempotent per process; the
 * boot sequence and `loadConfig()` both call it so a script that never boots
 * still reads its local file without a bootstrap.
 */
export function applyLocalEnvFile(
  env: NodeJS.ProcessEnv = process.env,
  path: string = resolve(process.cwd(), ".env"),
): LocalEnvFileResult {
  if (_localEnvApplied) return { file_present: false, mode: "none", applied: 0 };
  _localEnvApplied = true;
  if (!existsSync(path)) return { file_present: false, mode: "none", applied: 0 };

  const parsed = dotenv.parse(readFileSync(path));
  const vaultMode = infisicalBootstrapConfigured(env) || infisicalBootstrapConfigured(parsed);
  let applied = 0;
  for (const [key, value] of Object.entries(parsed)) {
    if (vaultMode && !key.startsWith("INFISICAL_")) continue;
    if (isSet(env[key])) continue;
    env[key] = value;
    applied++;
  }
  return { file_present: true, mode: vaultMode ? "bootstrap_only" : "all", applied };
}

export function markSecretsPlaneReady(): void {
  _secretsPlaneReady = true;
}

export function isSecretsPlaneReady(): boolean {
  return _secretsPlaneReady;
}

/** Configuration was requested while Infisical was configured but not loaded. */
export class ConfigBeforeHydrationError extends Error {
  readonly code = "CONFIG_BEFORE_HYDRATION";

  constructor() {
    super(
      "configuration was read before Infisical hydration completed; " +
        "call bootstrapEnvironment() from the entry point first",
    );
    this.name = "ConfigBeforeHydrationError";
  }
}

/** Test seam: forget per-process state. */
export function resetSecretsPlaneForTests(): void {
  _localEnvApplied = false;
  _secretsPlaneReady = false;
}
