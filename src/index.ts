/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 * version: 2.1.0
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { startApiServer } from "./api/index.js";
import {
  DeepSeekProviderConfigError,
  type DeepSeekProviderConfigFailure,
  validateDeepSeekProviderConfig,
} from "./build-intelligence/deepseek-provider-config.js";
import { bootstrapEnvironment } from "./core/boot.js";
import { ConfigBeforeHydrationError, loadConfig } from "./core/config.js";
import { MissingConfigKeyError } from "./core/config-keys.js";
import { closeDb, getDb, schema } from "./core/database/index.js";
import { createModuleLogger } from "./core/logger.js";
import { paidCallsOff, withPaidCallsSwitch } from "./core/paid-calls.js";
import { getScheduler } from "./core/scheduler.js";
import { InfisicalBootError, type InfisicalBootFailure } from "./core/secrets.js";
import { registerIntelligenceHandlers } from "./intelligence/index.js";
import { registerAeoHandlers } from "./modules/aeo-geo/index.js";
import { registerBehaviorHandlers } from "./modules/behavior-intelligence/index.js";
import { registerLinkHandlers } from "./modules/link-building/index.js";
import { registerSearchMeasurementHandlers } from "./modules/search-measurement/index.js";
import { registerSerpHandlers } from "./modules/serp-intelligence/index.js";
import { registerVitalsHandlers } from "./modules/web-vitals/index.js";
import { registerOutcomeReportHandlers } from "./reporting/outcome-report-job.js";
import { registerMemoryHandlers } from "./services/memory.js";
import { registerPlanExecutorHandlers } from "./services/plan-executor.js";

const logger = createModuleLogger("main");

// The LLM router is not constructed at boot: it needs OPENROUTER_API_KEY and
// PERPLEXITY_API_KEY, which are optional at boot (the build path calls DeepSeek
// directly). The first module that routes a task constructs it, and fails with
// MissingConfigKeyError naming the absent key. The reservation sweep this used
// to run here (`recoverExpiredBudgetReservations`) is a no-op returning 0.
async function initializeActiveClientBudgets(): Promise<void> {
  const activeClients = await getDb()
    .select({ id: schema.clients.id })
    .from(schema.clients)
    .where(eq(schema.clients.active, true));

  logger.info({ clientCount: activeClients.length }, "Active client budget accounts counted");
}

export async function main(): Promise<void> {
  // Infisical hydration runs before any configuration is validated or cached.
  const secretsMeta = await bootstrapEnvironment();
  logger.info(
    { source_mode: secretsMeta.source_mode, bootstrap_present: secretsMeta.bootstrap_present },
    "Secrets plane ready",
  );
  const config = loadConfig();
  // A missing, unreadable or invalid DEEPSEEK_PROVIDER_CONFIG_PATH, or a
  // dispatch model it does not price, fails here rather than on the first
  // paid build (DeepSeekProviderConfigError).
  validateDeepSeekProviderConfig();
  logger.info("Configuration validated");
  await initializeActiveClientBudgets();

  const scheduler = getScheduler();
  if (paidCallsOff()) {
    logger.warn(
      "DAILY_SPEND_CAP=0: paid provider calls are off. Paid scheduled jobs are skipped and builds are refused",
    );
  }
  const handlers = withPaidCallsSwitch(scheduler);
  registerSerpHandlers(handlers);
  registerVitalsHandlers(handlers);
  registerAeoHandlers(handlers);
  registerLinkHandlers(handlers);
  registerBehaviorHandlers(handlers);
  registerSearchMeasurementHandlers(handlers);
  registerPlanExecutorHandlers(handlers);
  registerMemoryHandlers(handlers);
  registerIntelligenceHandlers(handlers);
  registerOutcomeReportHandlers(handlers);
  await scheduler.start();
  logger.info("All modules registered and scheduler started");

  await startApiServer(config.BOT_PORT);

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutdown signal received");
    await scheduler.stop();
    await closeDb();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  logger.info(
    "L9 SEO Bot operational: SERP | Vitals | AEO/GEO | Links | Behavior | Governed Memory | " +
      "Intelligence Plane | Reporting Plane",
  );
}

const INFISICAL_FAILURE_LABELS: Record<InfisicalBootFailure, string> = {
  bootstrap_incomplete: "bootstrap_incomplete",
  insecure_site_url: "insecure_site_url",
  load_failed: "load_failed",
  not_loaded: "not_loaded",
};

const PROVIDER_CONFIG_FAILURE_LABELS: Record<DeepSeekProviderConfigFailure, string> = {
  missing_file: "missing_file",
  unreadable: "unreadable",
  not_json: "not_json",
  schema_invalid: "schema_invalid",
  model_without_pricing: "model_without_pricing",
};

/**
 * What the fatal startup handler prints: string literals chosen by error type,
 * never a property of the error (its message, name or code can carry
 * environment-derived text). The typed boot errors are named exactly.
 */
export function describeStartupError(error: unknown): string {
  if (error instanceof InfisicalBootError) {
    const label = INFISICAL_FAILURE_LABELS[error.failure] ?? "unknown_failure";
    return `InfisicalBootError INFISICAL_BOOT_FAILED ${label}`;
  }
  if (error instanceof ConfigBeforeHydrationError) {
    return "ConfigBeforeHydrationError CONFIG_BEFORE_HYDRATION";
  }
  if (error instanceof MissingConfigKeyError) return "MissingConfigKeyError CONFIG_KEY_MISSING";
  if (error instanceof DeepSeekProviderConfigError) {
    const label = PROVIDER_CONFIG_FAILURE_LABELS[error.reason] ?? "unknown_failure";
    return `DeepSeekProviderConfigError DEEPSEEK_PROVIDER_CONFIG_INVALID ${label}`;
  }
  return "unexpected startup error";
}

// Run only as the process entry point, so tests can import main().
const entry = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (entry === import.meta.url) {
  try {
    await main();
  } catch (error) {
    // Literals only (describeStartupError): never the error object, message or
    // name, which for a connection or validation failure can carry
    // environment-derived values.
    console.error(`Fatal startup error: ${describeStartupError(error)}`);
    process.exit(1);
  }
}
