/* L9_META
 * layer: module
 * role: llm_port
 * status: active
 *
 * Profile -> {provider, model, parameters} map (ADR-0018). This is the one place
 * a model id is chosen for a module profile. The shipped document points every
 * profile at DeepSeek; `LLM_PROFILE_CONFIG_PATH` names a JSON file that replaces
 * it whole, so changing a profile's model is a configuration edit.
 *
 * DeepSeek models and prices are not declared here: they are read from the one
 * DeepSeek pricing source, `src/build-intelligence/deepseek-provider-config.ts`
 * (ADR-0017), so the build path and the module path cannot disagree on a price.
 *
 * Fail closed: an unknown profile, a profile mapped to an undeclared provider,
 * or a model its provider does not declare (for DeepSeek: a model with no
 * configured pricing) is refused, never defaulted.
 */

import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  LlmModelNotConfiguredError,
  LlmProfileConfigInvalidError,
  LlmProfileUnknownError,
} from "./errors.js";
import { LLM_PROFILES, type LlmProfileId } from "./profiles.js";

export const LLM_PROFILE_CONFIG_PATH_ENV = "LLM_PROFILE_CONFIG_PATH";
export const LLM_PROFILE_CONFIG_SCHEMA = "l9.seo-bot-llm-profiles/v1" as const;

/** Provider ids the port knows an adapter shape for. */
export const LLM_PROVIDERS = ["deepseek", "router"] as const;
export type LlmProviderId = (typeof LLM_PROVIDERS)[number];

/**
 * A router "model" is a capability class: the router selects the concrete
 * model and prices and budgets the call itself (its persistent budget engine),
 * so the port records the cost the router reports.
 */
const routerClassSchema = z
  .object({
    task_type: z.string().trim().min(1),
    complexity: z.enum(["trivial", "low", "medium", "high", "critical"]),
    requires_reasoning: z.boolean().optional(),
  })
  .strict();

const parametersSchema = z
  .object({
    /** Default output cap; a request may lower or raise it up to the ceiling. */
    max_output_tokens: z.number().int().min(1).max(16_000),
    temperature: z.number().min(0).max(2).optional(),
    /** DeepSeek thinking mode. Stated explicitly: the provider default is enabled. */
    thinking: z.enum(["enabled", "disabled"]).optional(),
  })
  .strict();

const profileSchema = z
  .object({
    provider: z.enum(LLM_PROVIDERS),
    model: z.string().trim().min(1),
    parameters: parametersSchema,
  })
  .strict();

export const llmProfileConfigSchema = z
  .object({
    schema: z.literal(LLM_PROFILE_CONFIG_SCHEMA),
    providers: z
      .object({
        router: z
          .object({ models: z.record(z.string().min(1), routerClassSchema) })
          .strict()
          .optional(),
      })
      .strict(),
    profiles: z.record(z.string().min(1), profileSchema),
  })
  .strict();

export type LlmProfileConfig = z.infer<typeof llmProfileConfigSchema>;
export type LlmProfileEntry = z.infer<typeof profileSchema>;
export type LlmProfileParameters = z.infer<typeof parametersSchema>;
/** Peak USD per 1M tokens, as the DeepSeek provider configuration states them. */
export interface PricedModel {
  input_per_mtok: number;
  output_per_mtok: number;
}

/** Pricing for a DeepSeek model, or null when the DeepSeek configuration prices none. */
export type DeepSeekPricingLookup = (model: string) => PricedModel | null;
export type RouterModelClass = z.infer<typeof routerClassSchema>;

/** Hard ceiling on any one reply, the same bound the build path uses. */
export const LLM_OUTPUT_TOKEN_CEILING = 16_000;

const DEFAULT_MODEL = "deepseek-v4-pro";
const NO_THINKING = "disabled" as const;

/**
 * The shipped document: every profile on DeepSeek. Thinking is disabled on
 * every profile: these calls carry small output caps, and reasoning tokens
 * would otherwise consume them.
 */
export const DEFAULT_LLM_PROFILE_CONFIG: LlmProfileConfig = Object.freeze({
  schema: LLM_PROFILE_CONFIG_SCHEMA,
  providers: {},
  profiles: {
    "serp-analysis": {
      provider: "deepseek",
      model: DEFAULT_MODEL,
      parameters: { max_output_tokens: 3000, thinking: NO_THINKING },
    },
    "link-prospecting": {
      provider: "deepseek",
      model: DEFAULT_MODEL,
      parameters: { max_output_tokens: 3000, thinking: NO_THINKING },
    },
    "behavior-recommendations": {
      provider: "deepseek",
      model: DEFAULT_MODEL,
      parameters: { max_output_tokens: 3000, thinking: NO_THINKING },
    },
    "aeo-content": {
      provider: "deepseek",
      model: DEFAULT_MODEL,
      parameters: { max_output_tokens: 3000, thinking: NO_THINKING },
    },
    "plan-synthesis": {
      provider: "deepseek",
      model: DEFAULT_MODEL,
      parameters: { max_output_tokens: 1200, thinking: NO_THINKING },
    },
  },
}) as LlmProfileConfig;

/** Validate a document. Every shipped profile must be mapped; extra names are refused. */
export function parseLlmProfileConfig(value: unknown): LlmProfileConfig {
  const parsed = llmProfileConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new LlmProfileConfigInvalidError(
      `LLM profile configuration is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const names = Object.keys(parsed.data.profiles);
  const missing = LLM_PROFILES.filter((name) => !names.includes(name));
  const unknown = names.filter((name) => !(LLM_PROFILES as readonly string[]).includes(name));
  if (missing.length > 0 || unknown.length > 0) {
    throw new LlmProfileConfigInvalidError(
      `LLM profile configuration must map exactly the known profiles` +
        (missing.length ? `; missing: ${missing.join(", ")}` : "") +
        (unknown.length ? `; unknown: ${unknown.join(", ")}` : ""),
    );
  }
  return parsed.data;
}

/**
 * The configuration in force: the file named by `LLM_PROFILE_CONFIG_PATH`, else
 * the shipped default. A set but unreadable path is an error, never a silent
 * fallback to the default.
 */
export function loadLlmProfileConfig(env: NodeJS.ProcessEnv = process.env): LlmProfileConfig {
  const file = env[LLM_PROFILE_CONFIG_PATH_ENV]?.trim();
  if (!file) return DEFAULT_LLM_PROFILE_CONFIG;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    throw new LlmProfileConfigInvalidError(
      `${LLM_PROFILE_CONFIG_PATH_ENV} names an unreadable file (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    throw new LlmProfileConfigInvalidError(
      `${LLM_PROFILE_CONFIG_PATH_ENV} names a file that is not JSON`,
    );
  }
  return parseLlmProfileConfig(document);
}

/** A profile resolved against its provider's declarations. */
export type ResolvedProfile =
  | {
      profile: LlmProfileId;
      provider: "deepseek";
      model: string;
      parameters: LlmProfileParameters;
      pricing: PricedModel;
    }
  | {
      profile: LlmProfileId;
      provider: "router";
      model: string;
      parameters: LlmProfileParameters;
      routerClass: RouterModelClass;
    };

/**
 * Resolve `profile`, fail-closed. Unknown profile -> LlmProfileUnknownError; a
 * model the provider does not declare -> LlmModelNotConfiguredError.
 */
export function resolveProfile(
  config: LlmProfileConfig,
  profile: string,
  deepseekPricing: DeepSeekPricingLookup,
): ResolvedProfile {
  if (!Object.hasOwn(config.profiles, profile)) throw new LlmProfileUnknownError(profile);
  const entry = config.profiles[profile] as LlmProfileEntry;
  const id = profile as LlmProfileId;
  if (entry.provider === "deepseek") {
    const pricing = deepseekPricing(entry.model);
    if (!pricing) throw new LlmModelNotConfiguredError(profile, entry.provider, entry.model);
    return {
      profile: id,
      provider: "deepseek",
      model: entry.model,
      parameters: entry.parameters,
      pricing,
    };
  }
  const models = config.providers.router?.models ?? {};
  if (!Object.hasOwn(models, entry.model)) {
    throw new LlmModelNotConfiguredError(profile, entry.provider, entry.model);
  }
  return {
    profile: id,
    provider: "router",
    model: entry.model,
    parameters: entry.parameters,
    routerClass: models[entry.model] as RouterModelClass,
  };
}
