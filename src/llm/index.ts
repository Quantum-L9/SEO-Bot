/* L9_META
 * layer: module
 * role: llm_port
 * status: active
 *
 * Process wiring of the LLM port (ADR-0018): the profile configuration in
 * force, DeepSeek pricing from the one DeepSeek provider configuration, the
 * adapter for each provider (built on first use; the router only when its keys
 * are configured), memory context, and `llm_usage` rows.
 */

import { createDeepSeekChat } from "../build-intelligence/deepseek-llm.js";
import {
  loadDeepSeekProviderConfig,
  pricingFor,
} from "../build-intelligence/deepseek-provider-config.js";
import { getConfig } from "../core/config.js";
import { getDb, schema } from "../core/database/index.js";
import { createModuleLogger } from "../core/logger.js";
import { LLM_PROVIDER_TIMEOUT_MS } from "../services/llm-provider-timeout.js";
import { hydrateSeoContext } from "../services/memory.js";
import { createDeepSeekAdapter, type DeepSeekChat } from "./adapters/deepseek.js";
import { LlmProviderNotConfiguredError, LlmSpendRefusedError } from "./errors.js";
import { LlmPort, type LlmUsageRecord } from "./port.js";
import { type DeepSeekPricingLookup, loadLlmProfileConfig } from "./profile-config.js";
import type { LlmAdapterResolver, LlmProviderAdapter } from "./types.js";

const logger = createModuleLogger("llm");

/** llm_usage.client_id is uuid-typed; build-time seam clients are slugs. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The credentials and budget the adapters read. Every key is optional at boot. */
export interface LlmAdapterSettings {
  DEEPSEEK_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  PERPLEXITY_API_KEY?: string;
  DEFAULT_CLIENT_MONTHLY_BUDGET: number;
  DEFAULT_CLIENT_WEEKLY_TARGET: number;
  DEFAULT_CLIENT_WEEKLY_CEILING: number;
  GLOBAL_MONTHLY_HARD_CEILING: number;
  SURGE_THRESHOLD: number;
  /** Hard daily cap in USD; absent is no cap, 0 turns paid calls off. */
  DAILY_SPEND_CAP?: number;
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/**
 * Adapters built on first use. A missing key is refused with the key's name
 * when a profile needs that provider, never at boot. The router module is not
 * imported until a router-mapped call arrives with both router keys present.
 */
/**
 * The hard daily cap for router calls, as `LlmService.enforceDailyCap` applied
 * it: today's recorded spend against DAILY_SPEND_CAP. DeepSeek calls are capped
 * by the shared transport's own spend ledger. When today's spend cannot be
 * read, the call is refused rather than sent uncapped.
 */
export function dailyCapGate(
  cap: number | undefined,
  dailySpend: () => Promise<number>,
): (clientId: string) => Promise<void> {
  return async (clientId) => {
    if (cap === undefined) return;
    if (cap <= 0) {
      throw new LlmSpendRefusedError(
        clientId,
        "paid provider calls are off (DAILY_SPEND_CAP=0); not dispatched",
      );
    }
    let spent: number;
    try {
      spent = await dailySpend();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new LlmSpendRefusedError(
        clientId,
        `today's LLM spend could not be read (${reason}); DAILY_SPEND_CAP cannot be checked; not dispatched`,
      );
    }
    if (spent >= cap) {
      const detail = `daily spend USD ${spent.toFixed(2)} has reached DAILY_SPEND_CAP USD ${cap.toFixed(2)}`;
      throw new LlmSpendRefusedError(clientId, `${detail}; not dispatched`);
    }
  };
}

export function createAdapterResolver(
  settings: LlmAdapterSettings,
  deepseekChat: () => DeepSeekChat,
  dailySpend: () => Promise<number> = getDailyLlmSpend,
): LlmAdapterResolver {
  let deepseek: LlmProviderAdapter | null = null;
  let router: Promise<LlmProviderAdapter> | null = null;
  return async (provider, profile) => {
    if (provider === "deepseek") {
      if (!present(settings.DEEPSEEK_API_KEY)) {
        throw new LlmProviderNotConfiguredError("deepseek", "DEEPSEEK_API_KEY", profile);
      }
      deepseek ??= createDeepSeekAdapter(deepseekChat());
      return deepseek;
    }
    for (const key of ["OPENROUTER_API_KEY", "PERPLEXITY_API_KEY"] as const) {
      if (!present(settings[key])) throw new LlmProviderNotConfiguredError("router", key, profile);
    }
    router ??= import("./adapters/router.js").then(({ createRouterAdapter }) =>
      createRouterAdapter({
        openrouterApiKey: settings.OPENROUTER_API_KEY as string,
        perplexityApiKey: settings.PERPLEXITY_API_KEY as string,
        providerTimeoutMs: LLM_PROVIDER_TIMEOUT_MS,
        beforeDispatch: dailyCapGate(settings.DAILY_SPEND_CAP, dailySpend),
        budget: {
          monthlyBudgetPerClient: settings.DEFAULT_CLIENT_MONTHLY_BUDGET,
          weeklyTarget: settings.DEFAULT_CLIENT_WEEKLY_TARGET,
          weeklyHardCeiling: settings.DEFAULT_CLIENT_WEEKLY_CEILING,
          globalMonthlyHardCeiling: settings.GLOBAL_MONTHLY_HARD_CEILING,
          surgeThreshold: settings.SURGE_THRESHOLD,
        },
      }),
    );
    return router;
  };
}

/** DeepSeek pricing from the provider configuration in force (one pricing source). */
export function deepseekPricingFromConfig(
  env: NodeJS.ProcessEnv = process.env,
): DeepSeekPricingLookup {
  const providerConfig = loadDeepSeekProviderConfig(env);
  return (model) => pricingFor(providerConfig, model);
}

async function recordUsageRow(record: LlmUsageRecord): Promise<void> {
  if (!UUID_RE.test(record.clientId)) {
    logger.warn(
      { clientId: record.clientId, purpose: record.purpose },
      "Skipping LLM usage log: clientId is not a uuid (seam clients are slugs)",
    );
    return;
  }
  try {
    await getDb().insert(schema.llmUsage).values(record);
  } catch (error: unknown) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "Failed to log LLM usage to database",
    );
  }
}

/** Today's recorded LLM spend (UTC day), summed from `llm_usage`. */
export async function getDailyLlmSpend(): Promise<number> {
  const { gte, sql } = await import("drizzle-orm");
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  const result = await getDb()
    .select({ totalCost: sql<number>`COALESCE(SUM(${schema.llmUsage.cost}), 0)` })
    .from(schema.llmUsage)
    .where(gte(schema.llmUsage.timestamp, todayStart));
  return Number(result[0]?.totalCost ?? 0);
}

export function createLlmPort(
  deepseekChat: () => DeepSeekChat = () => createDeepSeekChat(),
): LlmPort {
  // Both configuration paths come from the validated config gateway (#185).
  const settings = getConfig();
  return new LlmPort({
    config: loadLlmProfileConfig({ LLM_PROFILE_CONFIG_PATH: settings.LLM_PROFILE_CONFIG_PATH }),
    deepseekPricing: deepseekPricingFromConfig({
      DEEPSEEK_PROVIDER_CONFIG_PATH: settings.DEEPSEEK_PROVIDER_CONFIG_PATH,
    }),
    adapters: createAdapterResolver(settings, deepseekChat),
    hydrateMemory: (clientId, request) =>
      hydrateSeoContext(clientId, request.profile, `[${request.module}] ${request.purpose}`, [
        request.module,
        request.profile,
      ]),
    recordUsage: recordUsageRow,
    warn: (message, detail) => logger.warn(detail, message),
  });
}

let singleton: LlmPort | null = null;

export function getLlmPort(): LlmPort {
  singleton ??= createLlmPort();
  return singleton;
}

/** Test seam: replace the process port, or forget it (null) so the next call rebuilds it. */
export function setLlmPortForTests(port: LlmPort | null): void {
  singleton = port;
}
