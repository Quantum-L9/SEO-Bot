/* L9_META
 * layer: module
 * role: llm_port
 * status: active
 *
 * Provider-neutral request and response of the LLM port, and the adapter
 * contract a provider implements (ADR-0018). Nothing here names a vendor or a
 * model; a request names a profile.
 */

import type { LlmRunRecorder, OperationAttempt } from "../services/llm-run-recorder.js";
import type { LlmProfileParameters, LlmProviderId, RouterModelClass } from "./profile-config.js";
import type { LlmProfileId } from "./profiles.js";

/**
 * Cost-accounting label written to `llm_usage.tier`. Reporting groups spend by
 * it; it never influences which provider or model serves the call.
 */
export type LlmUsageTier = "fast" | "standard" | "strategic";

export interface LlmRequest {
  profile: LlmProfileId;
  clientId: string;
  /** Module label recorded in usage and memory topics (e.g. `serp-intelligence`). */
  module: string;
  purpose: string;
  systemPrompt: string;
  userPrompt: string;
  /** `json` asks the provider for a JSON object reply. */
  output: "text" | "json";
  /** Output cap for this call; defaults to the profile's `max_output_tokens`. */
  maxOutputTokens?: number;
  usageTier?: LlmUsageTier;
  /** Receives the provider's per-dispatch attempt receipts, when supplied. */
  recorder?: LlmRunRecorder;
  signal?: AbortSignal;
}

export interface LlmResponse {
  content: string;
  profile: LlmProfileId;
  provider: LlmProviderId;
  model: string;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Null when the provider reported no usage: the charge is unknown, not zero. */
  costUsd: number | null;
}

/** What the port hands an adapter for exactly one dispatch. */
export interface ProviderCall {
  profile: LlmProfileId;
  model: string;
  parameters: LlmProfileParameters;
  /** Present only for router profiles: the capability class the router resolves. */
  routerClass?: RouterModelClass;
  clientId: string;
  module: string;
  purpose: string;
  systemPrompt: string;
  userPrompt: string;
  output: "text" | "json";
  maxOutputTokens: number;
  attempt: OperationAttempt;
  /** Receives the provider's per-dispatch receipts, when supplied. */
  recorder?: LlmRunRecorder;
  signal?: AbortSignal;
}

/** What an adapter returns for one completed dispatch. */
export interface ProviderReply {
  content: string;
  /** Model the provider reports having served, when it reports one. */
  model: string;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  /** Cost of the call as the provider side computed it; null when usage was not reported. */
  costUsd: number | null;
  /**
   * The provider side already knows the reply did not finish (a billed reply
   * cut at its cap or interrupted). The port records its usage, then refuses
   * it if it was to be parsed.
   */
  incomplete?: boolean;
}

/**
 * One provider behind the port. An adapter must raise `LlmTransportError` for
 * any reply that is not usable model output, so a caller never spends a
 * content repair on a provider fault. It reserves spend and records receipts
 * for its own dispatches (or its provider does, as the router's budget engine).
 */
export interface LlmProviderAdapter {
  readonly provider: LlmProviderId;
  complete(call: ProviderCall): Promise<ProviderReply>;
  /** Prepare per-client provider state (the router's persistent budget account). */
  initClient?(clientId: string): Promise<void>;
}

/**
 * Supplies the adapter for a provider, or throws `LlmProviderNotConfiguredError`
 * when its credential is absent. Asynchronous so an optional adapter (the
 * router) is imported only when it is actually configured and needed.
 */
export type LlmAdapterResolver = (
  provider: LlmProviderId,
  profile: LlmProfileId,
) => Promise<LlmProviderAdapter>;
