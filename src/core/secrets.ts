/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Thin adapter over `@quantum-l9/infisical-config`.
 *
 * Universal Auth bootstrap (`INFISICAL_CLIENT_ID` / `_SECRET` / `_PROJECT_ID`).
 * The secrets plane is FAIL-CLOSED once any bootstrap variable is set: a
 * partial bootstrap, a failed login or a failed fetch stops the process with
 * `InfisicalBootError` instead of continuing on whatever `process.env` holds.
 * With no bootstrap variable set (local development) nothing is loaded and the
 * process runs on `process.env` exactly as before. Caller-set environment
 * values are never overwritten (overwrite:false).
 */

import {
  type LoadSecretsOptions,
  type LoadSecretsResult,
  loadSecrets as loadInfisicalSecrets,
} from "@quantum-l9/infisical-config";
import { createModuleLogger } from "./logger.js";
import {
  INFISICAL_BOOTSTRAP_KEYS,
  infisicalBootstrapConfigured,
  isSecureEndpoint,
} from "./secrets-plane.js";

export { INFISICAL_BOOTSTRAP_KEYS, infisicalBootstrapConfigured };

const logger = createModuleLogger("secrets");

export type { LoadSecretsResult };

export type SourceMode = "process_env_only" | "infisical_hydrated";

export type HydrateSecretsMetadata = {
  bootstrap_present: boolean;
  source_mode: SourceMode;
  result: LoadSecretsResult;
};

export type InfisicalBootFailure =
  | "bootstrap_incomplete"
  | "insecure_site_url"
  | "load_failed"
  | "not_loaded";

/**
 * The secrets plane could not be hydrated while Infisical was configured.
 * The message names Infisical and the failure class, and never carries a
 * secret value: the underlying error text is not included because SDK errors
 * can echo request URLs.
 */
export class InfisicalBootError extends Error {
  readonly code = "INFISICAL_BOOT_FAILED";

  constructor(
    readonly failure: InfisicalBootFailure,
    detail: string,
  ) {
    super(`Infisical secrets plane failed closed (${failure}): ${detail}`);
    this.name = "InfisicalBootError";
  }
}

function isSet(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}

/** Hydrate process.env from Infisical through the package adapter. */
export async function loadSecrets(options: LoadSecretsOptions = {}): Promise<LoadSecretsResult> {
  // Never overwrite caller-set vars (an explicit process environment wins).
  return loadInfisicalSecrets({ logger, overwrite: false, ...options });
}

/**
 * Load secrets when the Infisical bootstrap is present and return provenance
 * metadata (never secret values). Throws `InfisicalBootError` when the
 * bootstrap is set and hydration does not complete.
 */
export async function hydrateSecretsIfConfigured(
  options: LoadSecretsOptions = {},
): Promise<HydrateSecretsMetadata> {
  if (!infisicalBootstrapConfigured()) {
    const result = await loadSecrets(options);
    return { bootstrap_present: false, source_mode: "process_env_only", result };
  }

  // Read by name: these are read before configuration exists (static-gates
  // RUNTIME_ONLY), and the literal reads are what that gate checks for.
  const bootstrap: Record<(typeof INFISICAL_BOOTSTRAP_KEYS)[number], string | undefined> = {
    INFISICAL_CLIENT_ID: process.env.INFISICAL_CLIENT_ID,
    INFISICAL_CLIENT_SECRET: process.env.INFISICAL_CLIENT_SECRET,
    INFISICAL_PROJECT_ID: process.env.INFISICAL_PROJECT_ID,
  };
  const missing = INFISICAL_BOOTSTRAP_KEYS.filter((key) => !isSet(bootstrap[key]));
  if (missing.length > 0) {
    throw new InfisicalBootError(
      "bootstrap_incomplete",
      `bootstrap is partially set; missing ${missing.join(", ")}`,
    );
  }

  // The machine identity's client secret is sent to this endpoint.
  const siteUrl = process.env.INFISICAL_SITE_URL;
  if (isSet(siteUrl) && !isSecureEndpoint(siteUrl ?? "")) {
    throw new InfisicalBootError("insecure_site_url", "INFISICAL_SITE_URL must be an https URL");
  }

  let result: LoadSecretsResult;
  try {
    result = await loadSecrets({ ...options, required: true });
  } catch {
    throw new InfisicalBootError(
      "load_failed",
      "machine-identity login or secret fetch did not complete",
    );
  }
  if (!result.loaded) {
    throw new InfisicalBootError("not_loaded", "the loader reported no secrets loaded");
  }

  logger.info(
    { source_mode: "infisical_hydrated", injected: result.injected, source: result.source },
    "Infisical secrets hydrate",
  );
  return { bootstrap_present: true, source_mode: "infisical_hydrated", result };
}
