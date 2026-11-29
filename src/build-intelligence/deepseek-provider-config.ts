/* L9_META
 * layer: module
 * role: build_intelligence_llm
 * status: active
 *
 * Provider configuration for the direct DeepSeek build-intelligence client:
 * which model ids may be dispatched, what each costs, and how far a transport
 * failure is retried. Models and pricing are configuration (campaign 8, D2),
 * never an allow-list in the adapter's logic. A model with no configured
 * pricing is still refused before dispatch: a reservation needs a price.
 */

import { readFileSync } from "node:fs";
import { z } from "zod";

/** Environment variable naming a JSON file that replaces the default document. */
export const DEEPSEEK_PROVIDER_CONFIG_PATH_ENV = "DEEPSEEK_PROVIDER_CONFIG_PATH";

export const DEEPSEEK_PROVIDER_CONFIG_SCHEMA = "l9.seo-bot-deepseek-provider-config/v1" as const;

const usdPerMTok = z.number().finite().positive();

const modelPricingSchema = z
  .object({
    /** Peak USD per 1M input tokens. A reservation is an upper bound. */
    input_per_mtok: usdPerMTok,
    /** Peak USD per 1M output tokens. */
    output_per_mtok: usdPerMTok,
  })
  .strict();

const transportRetrySchema = z
  .object({
    /**
     * Retries after the first dispatch of one logical call. Bounded here so a
     * configuration cannot turn a provider outage into an unbounded spend loop.
     */
    max_retries: z.number().int().min(0).max(5),
    base_delay_ms: z.number().int().min(0).max(60_000),
    max_delay_ms: z.number().int().min(0).max(120_000),
  })
  .strict()
  .refine((value) => value.max_delay_ms >= value.base_delay_ms, {
    message: "max_delay_ms must be at least base_delay_ms",
  });

export const deepSeekProviderConfigSchema = z
  .object({
    schema: z.literal(DEEPSEEK_PROVIDER_CONFIG_SCHEMA),
    default_model: z.string().trim().min(1),
    /** Basis recorded on every attempt receipt, so its cost can be recomputed. */
    pricing_basis: z.string().trim().min(1),
    models: z.record(z.string().trim().min(1), modelPricingSchema),
    transport_retry: transportRetrySchema,
  })
  .strict();

export type DeepSeekProviderConfig = z.infer<typeof deepSeekProviderConfigSchema>;
export type DeepSeekModelPricing = z.infer<typeof modelPricingSchema>;
export type DeepSeekTransportRetry = z.infer<typeof transportRetrySchema>;

/**
 * The shipped document. Prices match the published DeepSeek peak table used by
 * Website-Bot, so a reservation is never an under-count. Replace it with
 * `DEEPSEEK_PROVIDER_CONFIG_PATH` to add a model or change a price.
 */
export const DEFAULT_DEEPSEEK_PROVIDER_CONFIG: DeepSeekProviderConfig = Object.freeze({
  schema: DEEPSEEK_PROVIDER_CONFIG_SCHEMA,
  default_model: "deepseek-v4-pro",
  pricing_basis: "deepseek-peak-per-mtok",
  models: Object.freeze({
    "deepseek-flash": Object.freeze({ input_per_mtok: 0.3, output_per_mtok: 1.2 }),
    "deepseek-v4-pro": Object.freeze({ input_per_mtok: 1.32, output_per_mtok: 3.96 }),
  }),
  transport_retry: Object.freeze({ max_retries: 3, base_delay_ms: 1_000, max_delay_ms: 16_000 }),
}) as DeepSeekProviderConfig;

/** The provider configuration is unreadable or invalid. Nothing is dispatched. */
export class DeepSeekProviderConfigError extends Error {
  readonly code = "DEEPSEEK_PROVIDER_CONFIG_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "DeepSeekProviderConfigError";
  }
}

/** Validate a configuration document, fail-closed. */
export function parseDeepSeekProviderConfig(value: unknown): DeepSeekProviderConfig {
  const parsed = deepSeekProviderConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new DeepSeekProviderConfigError(
      `DeepSeek provider configuration is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}

/**
 * The configuration in force: the file named by `DEEPSEEK_PROVIDER_CONFIG_PATH`
 * when set, otherwise the shipped default. A set but unreadable path is an
 * error, never a silent fallback to the default.
 */
export function loadDeepSeekProviderConfig(
  env: NodeJS.ProcessEnv = process.env,
): DeepSeekProviderConfig {
  const file = env[DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]?.trim();
  if (!file) return DEFAULT_DEEPSEEK_PROVIDER_CONFIG;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    throw new DeepSeekProviderConfigError(
      `${DEEPSEEK_PROVIDER_CONFIG_PATH_ENV} names an unreadable file (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    throw new DeepSeekProviderConfigError(
      `${DEEPSEEK_PROVIDER_CONFIG_PATH_ENV} names a file that is not JSON`,
    );
  }
  return parseDeepSeekProviderConfig(document);
}

/** Pricing for `model`, or null when the configuration prices no such model. */
export function pricingFor(
  config: DeepSeekProviderConfig,
  model: string,
): DeepSeekModelPricing | null {
  return Object.hasOwn(config.models, model) ? (config.models[model] ?? null) : null;
}
