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
import { bootstrapEnvironment } from "./core/boot.js";
import { loadConfig } from "./core/config.js";
import { closeDb, getDb, schema } from "./core/database/index.js";
import { createModuleLogger } from "./core/logger.js";
import { getScheduler } from "./core/scheduler.js";
import { registerIntelligenceHandlers } from "./intelligence/index.js";
import { registerAeoHandlers } from "./modules/aeo-geo/index.js";
import { registerBehaviorHandlers } from "./modules/behavior-intelligence/index.js";
import { registerLinkHandlers } from "./modules/link-building/index.js";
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
  logger.info("Configuration validated");
  await initializeActiveClientBudgets();

  const scheduler = getScheduler();
  registerSerpHandlers(scheduler);
  registerVitalsHandlers(scheduler);
  registerAeoHandlers(scheduler);
  registerLinkHandlers(scheduler);
  registerBehaviorHandlers(scheduler);
  registerPlanExecutorHandlers(scheduler);
  registerMemoryHandlers(scheduler);
  registerIntelligenceHandlers(scheduler);
  registerOutcomeReportHandlers(scheduler);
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

// Run only as the process entry point, so tests can import main().
const entry = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (entry === import.meta.url) {
  try {
    await main();
  } catch (error) {
    // Name and message only: never the error object, whose properties may hold
    // request configuration or environment-derived values.
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
    console.error(`Fatal startup error: ${reason}`);
    process.exit(1);
  }
}
