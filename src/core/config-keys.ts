/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Keys that are optional at boot but required by the one module that uses
 * them. The module resolves the key at the point of use; when it is absent the
 * call fails with `MissingConfigKeyError`, which names the key and the
 * consumer and never a value. Takes the validated config explicitly, so this
 * module has no dependency on the loader.
 */

export type OptionalSecretKey = "OPENROUTER_API_KEY" | "PERPLEXITY_API_KEY" | "DEEPSEEK_API_KEY";

export class MissingConfigKeyError extends Error {
  readonly code = "CONFIG_KEY_MISSING";

  constructor(
    readonly key: OptionalSecretKey,
    readonly consumer: string,
  ) {
    super(`${key} is required by ${consumer} and is not configured`);
    this.name = "MissingConfigKeyError";
  }
}

export function requireConfigKey(
  config: Partial<Record<OptionalSecretKey, string | undefined>>,
  key: OptionalSecretKey,
  consumer: string,
): string {
  const value = config[key];
  if (value === undefined || value.trim() === "") {
    throw new MissingConfigKeyError(key, consumer);
  }
  return value;
}
