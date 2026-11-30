/* L9_META
 * layer: module
 * role: llm_port
 * status: active
 *
 * Typed failures of the LLM port (ADR-0018). Every refusal before dispatch has
 * its own code, so a caller and the run evidence can tell "not configured"
 * from "the provider failed" without parsing a message. No error message ever
 * carries a key, a prompt or a reply.
 */

export type LlmPortErrorCode =
  | "LLM_PROFILE_UNKNOWN"
  | "LLM_PROFILE_CONFIG_INVALID"
  | "LLM_MODEL_NOT_CONFIGURED"
  | "LLM_PROVIDER_NOT_CONFIGURED"
  | "LLM_PROVIDER_UNAVAILABLE"
  | "LLM_SPEND_REFUSED"
  | "LLM_TRANSPORT_ERROR";

export class LlmPortError extends Error {
  constructor(
    readonly code: LlmPortErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LlmPortError";
  }
}

/** The request named a profile the configuration does not define. Refused, never defaulted. */
export class LlmProfileUnknownError extends LlmPortError {
  constructor(readonly profile: string) {
    super("LLM_PROFILE_UNKNOWN", `LLM profile ${profile} is not configured; not dispatched`);
    this.name = "LlmProfileUnknownError";
  }
}

/** The profile configuration document is unreadable or invalid. */
export class LlmProfileConfigInvalidError extends LlmPortError {
  constructor(message: string) {
    super("LLM_PROFILE_CONFIG_INVALID", message);
    this.name = "LlmProfileConfigInvalidError";
  }
}

/**
 * The profile names a model its provider does not declare. For a provider that
 * is priced per token this means the model has no configured pricing: a
 * reservation needs a price, so the call is refused before dispatch.
 */
export class LlmModelNotConfiguredError extends LlmPortError {
  constructor(
    readonly profile: string,
    readonly provider: string,
    readonly model: string,
  ) {
    super(
      "LLM_MODEL_NOT_CONFIGURED",
      `LLM profile ${profile} maps to ${provider} model ${model}, which has no configured pricing; not dispatched`,
    );
    this.name = "LlmModelNotConfiguredError";
  }
}

/** The provider a profile maps to has no credential configured. */
export class LlmProviderNotConfiguredError extends LlmPortError {
  constructor(
    readonly provider: string,
    readonly key: string,
    readonly profile: string,
  ) {
    super(
      "LLM_PROVIDER_NOT_CONFIGURED",
      `${key} is required by LLM provider ${provider} (profile ${profile}) and is not configured; not dispatched`,
    );
    this.name = "LlmProviderNotConfiguredError";
  }
}

/** No adapter is registered for the provider a profile maps to. */
export class LlmProviderUnavailableError extends LlmPortError {
  constructor(
    readonly provider: string,
    readonly profile: string,
  ) {
    super(
      "LLM_PROVIDER_UNAVAILABLE",
      `LLM provider ${provider} (profile ${profile}) has no adapter in this process; not dispatched`,
    );
    this.name = "LlmProviderUnavailableError";
  }
}

/** A spend ceiling refused the reservation. Nothing was dispatched. */
export class LlmSpendRefusedError extends LlmPortError {
  constructor(
    readonly clientId: string,
    detail: string,
  ) {
    super("LLM_SPEND_REFUSED", `LLM spend refused for ${clientId}: ${detail}`);
    this.name = "LlmSpendRefusedError";
  }
}

/**
 * The provider returned no usable reply (network, timeout, non-2xx, unreadable
 * body). Not model output, so a caller must not spend a content repair on it.
 */
export class LlmTransportError extends LlmPortError {
  constructor(
    readonly provider: string,
    message: string,
  ) {
    super("LLM_TRANSPORT_ERROR", message);
    this.name = "LlmTransportError";
  }
}
