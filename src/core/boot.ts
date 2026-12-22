/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The one boot sequence every entry point runs before reading configuration:
 * server start (`src/index.ts`), migrations (`src/core/database/migrate.ts`),
 * and `scripts/add-client.ts`. (`scripts/request-site-build.ts` is a retired
 * stub that loads no secret: site builds are owned by Website-Bot.)
 *
 *   1. apply the local `.env` file under the vault-first rule (secrets-plane.ts);
 *   2. hydrate from Infisical, failing closed when the bootstrap is set;
 *   3. mark the secrets plane ready, which is what lets `loadConfig()` run;
 *   4. re-apply BOT_LOG_LEVEL, which Infisical may have supplied.
 *
 * Nothing here validates configuration: the caller does that afterwards with
 * `loadConfig()`, against the hydrated environment.
 */

import { applyLogLevelFromEnv } from "./logger.js";
import { type HydrateSecretsMetadata, hydrateSecretsIfConfigured } from "./secrets.js";
import { applyLocalEnvFile, markSecretsPlaneReady } from "./secrets-plane.js";

export async function bootstrapEnvironment(): Promise<HydrateSecretsMetadata> {
  applyLocalEnvFile();
  const meta = await hydrateSecretsIfConfigured();
  markSecretsPlaneReady();
  applyLogLevelFromEnv();
  return meta;
}
