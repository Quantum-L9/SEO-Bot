/* L9_META
 * layer: module
 * role: build_intelligence_llm
 * status: active
 *
 * Direct DeepSeek calls for the build-intelligence producers, and the one
 * DeepSeek transport the LLM port's adapter reuses (createDeepSeekChat,
 * ADR-0018).
 */

import { randomUUID } from "node:crypto";
import { getConfig } from "../core/config.js";
import type { LlmCallCounter } from "../services/llm.js";
import {
  isTruncatedFinish,
  LlmOutputTruncatedError,
  parseJsonFromLlm,
} from "../services/llm-parse.js";
import { LLM_PROVIDER_TIMEOUT_MS } from "../services/llm-provider-timeout.js";
import type {
  LlmRunRecorder,
  OperationAttempt,
  ProviderAttemptOutcome,
  ProviderAttemptReceipt,
} from "../services/llm-run-recorder.js";
import {
  DEFAULT_DEEPSEEK_PROVIDER_CONFIG,
  type DeepSeekProviderConfig,
  DeepSeekProviderConfigError,
  pricingFor,
  validateDeepSeekProviderConfig,
} from "./deepseek-provider-config.js";
import { siteSpendIds } from "./site-spend-ids.js";
import {
  clearSpendLedger,
  type DirectSpendCeilings,
  defaultSpendLedgerDir,
  reserveDirectSpendEntry,
  settleDirectSpend,
  spendRefusalMessage,
} from "./spend-ledger.js";

const DEEPSEEK_PROVIDER = "deepseek";
const DEFAULT_BASE_URL = "https://api.deepseek.com";

/**
 * DeepSeek pricing basis recorded on every attempt receipt: cost is computed
 * from the provider-reported usage at the configured peak table, so it is an
 * upper bound that anyone can recompute from the receipt's own token counts.
 */
export const DEEPSEEK_PRICING_BASIS = DEFAULT_DEEPSEEK_PROVIDER_CONFIG.pricing_basis;

/**
 * Build-intelligence operations this client serves. Each one has exactly one
 * typed provider policy below; an operation without a policy is refused before
 * dispatch.
 */
export type BuildIntelligenceOperation =
  | "SEO_CONTENT_BLUEPRINT"
  | "STRUCTURED_CONTENT_GENERATION"
  | "CONTENT_VALIDATION";

/**
 * Per-operation provider policy. Every DeepSeek request states its thinking
 * mode explicitly from here. Nothing relies on the provider default, which
 * enables thinking at reasoning_effort high when the request sets neither
 * `thinking` nor `reasoning_effort`. Reasoning tokens then consume the output
 * budget of a structured reply.
 *
 * DeepSeek chat-completions request fields used (api-docs.deepseek.com,
 * create-chat-completion): `thinking: { type: "enabled" | "disabled" }`, which
 * takes precedence over `reasoning_effort`, and
 * `response_format: { type: "json_object" }`.
 */
export interface DeepSeekProviderPolicy {
  /** Stable name recorded on every attempt receipt. */
  readonly name: string;
  readonly responseFormat: "json_object";
  readonly thinking: "enabled" | "disabled";
  /**
   * Sampling temperature sent on every request of the operation, so no reply
   * is sampled at the provider default (1.0). DeepSeek documents that
   * temperature has no effect in thinking mode, so a policy that enables
   * thinking states null and sends none.
   */
  readonly temperature: number | null;
}

/** Name of the thinking and output-format contract every JSON policy shares. */
export const STRUCTURED_JSON_NO_THINKING_POLICY_NAME = "structured-json/thinking-disabled@1";

function structuredJsonPolicy(temperature: number): DeepSeekProviderPolicy {
  return Object.freeze({
    name: STRUCTURED_JSON_NO_THINKING_POLICY_NAME,
    responseFormat: "json_object",
    thinking: "disabled",
    temperature,
  });
}

/**
 * Temperatures are pinned per operation. The judge (CONTENT_VALIDATION) runs
 * at 0 so a verdict is as repeatable as the provider allows; drafts run below
 * the provider default so a repair and a resume see comparable prose; the
 * blueprint is an analysis task and sits between the two.
 */
export const DEEPSEEK_PROVIDER_POLICIES: Readonly<
  Record<BuildIntelligenceOperation, DeepSeekProviderPolicy>
> = Object.freeze({
  SEO_CONTENT_BLUEPRINT: structuredJsonPolicy(0.3),
  STRUCTURED_CONTENT_GENERATION: structuredJsonPolicy(0.7),
  CONTENT_VALIDATION: structuredJsonPolicy(0),
});

/** Structured JSON output: thinking off, so the whole budget is the reply. */
export const STRUCTURED_JSON_NO_THINKING: DeepSeekProviderPolicy =
  DEEPSEEK_PROVIDER_POLICIES.STRUCTURED_CONTENT_GENERATION;

/** The policy for an operation, or null when it has none (refused, never defaulted). */
export function providerPolicyFor(operation: string): DeepSeekProviderPolicy | null {
  return Object.hasOwn(DEEPSEEK_PROVIDER_POLICIES, operation)
    ? DEEPSEEK_PROVIDER_POLICIES[operation as BuildIntelligenceOperation]
    : null;
}

/** The DeepSeek request-body fields a policy fixes. */
export function policyRequestFields(policy: DeepSeekProviderPolicy): {
  response_format: { type: "json_object" };
  thinking: { type: "enabled" | "disabled" };
  temperature?: number;
} {
  return {
    response_format: { type: policy.responseFormat },
    thinking: { type: policy.thinking },
    ...(policy.thinking === "disabled" && policy.temperature !== null
      ? { temperature: policy.temperature }
      : {}),
  };
}

/** What a chat call (createDeepSeekChat) overrides in one dispatch. */
interface DeepSeekChatOverride {
  model: string;
  /** null asks for a plain-text reply. */
  responseFormat: "json_object" | null;
  /** false returns a reply cut at its cap instead of throwing. */
  truncationIsError: boolean;
  /** The caller's cancellation: aborts the dispatch and is never retried. */
  signal?: AbortSignal;
}

/** Request fields for a chat call: thinking always stated, JSON format only when asked. */
function chatRequestFields(
  policy: DeepSeekProviderPolicy,
  chat: DeepSeekChatOverride,
): Record<string, unknown> {
  const { response_format: _format, ...rest } = policyRequestFields(policy);
  return chat.responseFormat ? { response_format: { type: chat.responseFormat }, ...rest } : rest;
}

/** One chat-completions call as the LLM port's DeepSeek adapter sends it. */
export interface DeepSeekChatCall {
  /** Recorded as the receipt's operation, e.g. `profile:serp-analysis`. */
  operation: string;
  policyName: string;
  model: string;
  clientId: string;
  module: string;
  purpose: string;
  systemPrompt: string;
  userPrompt: string;
  maxOutputTokens: number;
  responseFormat?: "json_object";
  thinking: "enabled" | "disabled";
  temperature?: number;
  attempt: OperationAttempt;
  recorder?: LlmRunRecorder;
  buildId?: string;
  signal?: AbortSignal;
}

export interface DeepSeekChatResult {
  content: string;
  finishReason: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  /** Null when the provider reported no usage. */
  costUsd: number | null;
  /** The reply did not finish (cut at its cap or interrupted); never parse it. */
  incomplete: boolean;
}

/**
 * The batch a purpose names: `global-intent`, `batch-N`, or null. The
 * blueprint producer's purposes are `seo-content-blueprint:global-intent:<build>`
 * and `seo-content-blueprint:batch-<n>:<build>`.
 */
export function batchFromPurpose(purpose: string): string | null {
  const batch = /(?:^|:)batch-(\d+)(?::|$)/.exec(purpose);
  if (batch) return `batch-${batch[1]}`;
  if (/(?:^|:)global-intent(?::|$)/.test(purpose)) return "global-intent";
  return null;
}

/** Where a typed provider failure happened, carried to the API response. */
export interface ProviderFailureSite {
  operation: string;
  purpose: string;
  batch: string | null;
  attempt: OperationAttempt;
}

export class ProviderRequestError extends Error {
  readonly code: string = "PROVIDER_NOT_CONFIGURED";
  site?: ProviderFailureSite;
  constructor(message: string) {
    super(message);
    this.name = "ProviderRequestError";
  }
}

/** The spend ledger refused the reservation; nothing was dispatched. */
export class BudgetExhaustedError extends Error {
  readonly code = "SPEND_CAP_REFUSED";
  site?: ProviderFailureSite;
  constructor(message: string) {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}

export class TaskValidationError extends Error {
  readonly code = "PROVIDER_NOT_CONFIGURED";
  site?: ProviderFailureSite;
  constructor(message: string) {
    super(message);
    this.name = "TaskValidationError";
  }
}
const OUTPUT_CEILING = 16_000;
/**
 * Why DeepSeek refused a request for good, with the meanings the DataForSEO
 * client gives the same words: `credential` is a refused key, `configuration`
 * an account an operator must change (insufficient balance), `request_refused`
 * any other permanent refusal.
 */
export type DeepSeekProviderFault = "credential" | "configuration" | "request_refused";
/**
 * Upstream DeepSeek failure (timeout, network, or non-2xx). Not model output,
 * so callers must not spend a repair on it. It is a ProviderRequestError, so
 * callers that treat provider failures as terminal keep doing so.
 */
export class DeepSeekTransportError extends ProviderRequestError {
  override readonly code: string = "DEEPSEEK_TRANSPORT_ERROR";
  /**
   * Whether the same request could succeed if sent again: the classification
   * the transport retry loop used (429, 5xx, timeout, network, unreadable
   * body). False for a status the provider documents as permanent for this
   * request and for the caller's own cancellation.
   */
  retryable = true;
  /** What a non-retryable failure means; read only when `retryable` is false. */
  providerFault: DeepSeekProviderFault = "request_refused";
  constructor(message: string) {
    super(message);
    this.name = "DeepSeekTransportError";
  }
}
/**
 * DeepSeek refused the configured credential (HTTP 401 or 403). Sending the
 * request again cannot succeed until an operator fixes the key, so it is never
 * retried. The message names the status and operation only, never the key.
 */
export class DeepSeekProviderAuthError extends DeepSeekTransportError {
  override readonly code = "DEEPSEEK_PROVIDER_AUTH_FAILED";
  override retryable = false;
  override providerFault: DeepSeekProviderFault = "credential";
  constructor(message: string) {
    super(message);
    this.name = "DeepSeekProviderAuthError";
  }
}
/**
 * DeepSeek answered a JSON-mode request with blank or whitespace-only content
 * and finish_reason `stop`. DeepSeek documents this case (guides/json_mode:
 * content "may contain only spaces ... even when finish_reason is stop") and
 * says to retry the request. It is a provider fault, not model output: it is
 * retried as transport, never repaired, and surfaces typed when the bounded
 * transport retries are spent.
 */
export class DeepSeekBlankReplyError extends DeepSeekTransportError {
  override readonly code = "DEEPSEEK_BLANK_REPLY";
  constructor(message: string) {
    super(message);
    this.name = "DeepSeekBlankReplyError";
  }
}

/**
 * The local spend ledger could not be read or written, so no reservation was
 * made and nothing was dispatched. Infrastructure, never a schema failure:
 * callers must not spend a repair on it.
 */
export class SpendLedgerIoError extends ProviderRequestError {
  override readonly code = "SPEND_LEDGER_IO_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "SpendLedgerIoError";
  }
}

/**
 * The provider configuration (DEEPSEEK_PROVIDER_CONFIG_PATH) is unreadable or
 * invalid, so the client cannot price or bound a request. A typed provider
 * failure (non-retryable 500 at the API), never a generic one; nothing is
 * dispatched.
 */
export class DeepSeekProviderConfigInvalidError extends ProviderRequestError {
  override readonly code = "DEEPSEEK_PROVIDER_CONFIG_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "DeepSeekProviderConfigInvalidError";
  }
}

/**
 * A DeepSeek reply that did not finish. Same code and contract as
 * `LlmOutputTruncatedError` (never parsed, never repaired), plus the token
 * measurements that show where the budget went.
 */
export class DeepSeekOutputTruncatedError extends LlmOutputTruncatedError {
  readonly site: ProviderFailureSite;
  readonly promptTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly policy: string;
  constructor(details: {
    site: ProviderFailureSite;
    maxOutputTokens: number;
    outputTokens: number;
    promptTokens: number | null;
    reasoningTokens: number | null;
    finishReason: string | null | undefined;
    responseLength: number;
    policy: string;
  }) {
    super({
      operation: details.site.operation,
      purpose: details.site.purpose,
      attempt: details.site.attempt,
      maxOutputTokens: details.maxOutputTokens,
      outputTokens: details.outputTokens,
      finishReason: details.finishReason,
      responseLength: details.responseLength,
    });
    this.name = "DeepSeekOutputTruncatedError";
    this.site = details.site;
    this.promptTokens = details.promptTokens;
    this.reasoningTokens = details.reasoningTokens;
    this.policy = details.policy;
  }
}

/**
 * Per-operation output caps of this client (its task profile). The judge's cap
 * (CONTENT_VALIDATION) was 2,500 tokens until c9-live-6, where a critique with
 * locations and reasons stopped at it on /how-it-works (output_tokens=2500,
 * response length 10,627 characters, finish_reason=length). The recorded QAP
 * judge fixtures predate critiques (171 to 189 characters each), so the live
 * reply is the sizing evidence: 6,000 is 2.4× the truncated reply and about
 * 2.8× the prompt-bounded reply (content-validator.ts JUDGE_MAX_*, ~2,100).
 *
 * Known mismatch, kept on purpose (CTO decision, LIVE-F): the optional
 * LLM-Router adapter's profile (src/services/improve-llm-policy.ts) still
 * gives CONTENT_VALIDATION 2,500 output tokens. That adapter is not on the
 * live build path, which uses this client; change it only when it is.
 */
export const DEFAULT_OUTPUT_TOKENS: Readonly<Record<string, number>> = {
  SEO_CONTENT_BLUEPRINT: 5_000,
  STRUCTURED_CONTENT_GENERATION: 12_000,
  CONTENT_VALIDATION: 6_000,
};

export interface BuildIntelligenceLlmArgs<T> {
  clientId: string;
  module: string;
  purpose: string;
  systemPrompt: string;
  userPrompt: string;
  validate: (value: unknown) => T;
  schemaRepairAttempts?: 0 | 1;
  callCounter?: LlmCallCounter;
  recorder?: LlmRunRecorder;
  expectedOutputTokens?: number;
  buildId?: string;
}

export interface BuildIntelligenceLlm {
  strategizeJson<T>(args: BuildIntelligenceLlmArgs<T>): Promise<T>;
  executePolicyJson<T>(
    operation: BuildIntelligenceOperation,
    args: BuildIntelligenceLlmArgs<T>,
  ): Promise<T>;
}

type Transport = (url: string, init: RequestInit) => Promise<Response>;

interface Completion {
  choices?: Array<{
    finish_reason?: string;
    message?: { content?: string };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

/**
 * A reply DeepSeek did not finish naturally. Only `stop` means the model ended
 * its own output. `length` is the cap, and `insufficient_system_resource`,
 * `aborted` and `content_filter` (api-docs.deepseek.com, create-chat-completion,
 * finish_reason enum) are interruptions that leave a partial reply. A missing
 * reason proves nothing about completeness. None of these is ever parsed: a cut
 * JSON body would otherwise surface as "LLM did not return valid JSON" (QAP
 * canary8) instead of the typed truncation it is.
 */
export function isIncompleteFinish(finishReason: string | null | undefined): boolean {
  return finishReason !== "stop";
}

function reportedCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

interface DeepSeekSettings {
  apiKey: string;
  model: string;
  baseUrl: string;
  ceilings: DirectSpendCeilings;
}

export function resetDeepSeekSpendForTests(): void {
  clearSpendLedger();
}

function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function settingsFromParts(
  apiKey: string | undefined,
  model: string | undefined,
  baseUrl: string | undefined,
  ceilings: DirectSpendCeilings,
  providerConfig: DeepSeekProviderConfig,
): DeepSeekSettings {
  return {
    apiKey: apiKey?.trim() ?? "",
    model: model?.trim() || providerConfig.default_model,
    baseUrl: withoutTrailingSlashes(baseUrl?.trim() || DEFAULT_BASE_URL),
    ceilings,
  };
}

/**
 * Upper bound on the tokens the chat template wraps two messages in (role
 * markers, separators, the assistant prefix): a few dozen, bounded generously.
 */
const CHAT_TEMPLATE_TOKENS = 64;

async function reserveSpend(
  dir: string,
  siteIds: (clientId: string) => Promise<readonly string[]>,
  args: BuildIntelligenceLlmArgs<unknown>,
  ceilings: DirectSpendCeilings,
  reservation: number,
  now: Date,
  operation: string,
): Promise<string> {
  const client = args.clientId;
  const result = reserveDirectSpendEntry({
    dir,
    clientId: client,
    siteIds: await siteIds(client),
    buildId: args.buildId ?? "",
    usd: reservation,
    ceilings,
    now,
    provider: "deepseek",
    operation,
  });
  if ("entryId" in result) return result.entryId;
  throw new BudgetExhaustedError(spendRefusalMessage(result.refused, client, args.buildId ?? ""));
}

function settingsFromConfig(
  providerConfig: DeepSeekProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): DeepSeekSettings {
  const config = getConfig();
  // The canonical config gives DEEPSEEK_MODEL a default of its own, which would
  // always shadow the provider configuration's `default_model`. Only an
  // explicitly set DEEPSEEK_MODEL overrides the provider configuration.
  const explicitModel = env.DEEPSEEK_MODEL?.trim() ? config.DEEPSEEK_MODEL : undefined;
  return settingsFromParts(
    config.DEEPSEEK_API_KEY,
    explicitModel,
    config.DEEPSEEK_BASE_URL,
    {
      monthlyUsd: config.DEFAULT_CLIENT_MONTHLY_BUDGET,
      weeklyUsd: config.DEFAULT_CLIENT_WEEKLY_CEILING,
      globalMonthlyUsd: config.GLOBAL_MONTHLY_HARD_CEILING,
      dailyUsd: config.DAILY_SPEND_CAP,
    },
    providerConfig,
  );
}

/** Price a receipt from provider-reported usage; null when usage is missing. */
function attemptCost(
  providerConfig: DeepSeekProviderConfig,
  model: string,
  promptTokens: number | null,
  completionTokens: number | null,
): number | null {
  const pricing = pricingFor(providerConfig, model);
  if (!pricing || promptTokens === null || completionTokens === null) return null;
  return (
    (promptTokens * pricing.input_per_mtok + completionTokens * pricing.output_per_mtok) / 1_000_000
  );
}

/** The receipt outcome a pre-dispatch refusal records. */
function refusalOutcome(error: Error, fallback: ProviderAttemptOutcome): ProviderAttemptOutcome {
  if (error instanceof BudgetExhaustedError) return "SPEND_CAP_REFUSED";
  if (error instanceof SpendLedgerIoError) return "SPEND_LEDGER_ERROR";
  return fallback;
}

/** Load the provider configuration, typing a failure as a provider error. */
function providerConfigFrom(env: NodeJS.ProcessEnv): DeepSeekProviderConfig {
  try {
    return validateDeepSeekProviderConfig(env, { requireModelPricing: false });
  } catch (error) {
    if (error instanceof DeepSeekProviderConfigError) {
      throw new DeepSeekProviderConfigInvalidError(error.message);
    }
    throw error;
  }
}

/** HTTP statuses DeepSeek documents as transient (quick_start/error_codes). */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** `Retry-After` in milliseconds, when the provider sent a usable one. */
function retryAfterMs(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (header === null) return null;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

/** Exponential backoff for retry `n` (0-based), never above the configured cap. */
export function transportBackoffMs(
  retry: { base_delay_ms: number; max_delay_ms: number },
  n: number,
  providerHintMs: number | null,
): number {
  const exponential = Math.min(retry.max_delay_ms, retry.base_delay_ms * 2 ** n);
  return Math.min(retry.max_delay_ms, Math.max(exponential, providerHintMs ?? 0));
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Construction options shared by the build client and the chat transport. */
interface DeepSeekClientOptions {
  env?: NodeJS.ProcessEnv;
  transport?: Transport;
  ceilings?: DirectSpendCeilings;
  ledgerDir?: string;
  /** Every id a site's spend is recorded under; defaults to `siteSpendIds` (the database). */
  siteIds?: (clientId: string) => Promise<readonly string[]>;
  now?: () => Date;
  /** Provider configuration; defaults to `validateDeepSeekProviderConfig(env)` (lazy, without the model check). */
  providerConfig?: DeepSeekProviderConfig;
  /** Waits between transport retries; injected by tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic milliseconds for attempt durations; injected by tests. */
  clock?: () => number;
}

function createDeepSeekCore(options?: DeepSeekClientOptions) {
  const transport = options?.transport ?? ((url, init) => fetch(url, init));
  const ledgerDir = options?.ledgerDir ?? defaultSpendLedgerDir();
  const siteIds = options?.siteIds ?? siteSpendIds;
  const now = options?.now ?? (() => new Date());
  const sleep = options?.sleep ?? defaultSleep;
  const clock = options?.clock ?? (() => performance.now());
  const providerConfig = options?.providerConfig ?? providerConfigFrom(options?.env ?? process.env);
  const settings = options?.env
    ? settingsFromParts(
        options.env.DEEPSEEK_API_KEY,
        options.env.DEEPSEEK_MODEL,
        options.env.DEEPSEEK_BASE_URL,
        options.ceilings ?? {
          monthlyUsd: 200,
          weeklyUsd: 100,
          globalMonthlyUsd: 2000,
        },
        providerConfig,
      )
    : settingsFromConfig(providerConfig);

  function record(args: BuildIntelligenceLlmArgs<unknown>, receipt: ProviderAttemptReceipt): void {
    args.recorder?.recordProviderAttempt(receipt);
  }

  interface Attempt {
    content: string;
    receipt: ProviderAttemptReceipt;
  }

  /** One dispatch that did not yield a usable reply, already recorded. */
  interface FailedDispatch {
    error: DeepSeekTransportError;
    retryable: boolean;
    retryAfterMs: number | null;
  }

  /**
   * One logical provider call: the first dispatch plus at most
   * `transport_retry.max_retries` transport retries. A retry answers a provider
   * fault (429, 5xx, timeout, network error, unreadable body, or a blank JSON
   * reply with finish_reason stop). It is not a content repair: it re-sends the
   * same prompt, never spends the caller's repair, and each dispatch records
   * its own receipt with its own outcome, duration and retry index.
   *
   * Every exit records exactly one receipt per dispatch, except a reply that
   * came back usable: its receipt is returned unrecorded so the caller can
   * record the schema outcome once it has validated the reply. Call counters
   * and router attribution count the logical call once, on the usable reply.
   */
  async function complete(
    operation: string,
    policy: DeepSeekProviderPolicy,
    args: BuildIntelligenceLlmArgs<unknown>,
    userPrompt: string,
    maxOutputTokens: number,
    attempt: OperationAttempt,
    chat?: DeepSeekChatOverride,
  ): Promise<Attempt> {
    // A chat call (createDeepSeekChat) names its own model, output format and
    // truncation handling; a build operation keeps the configured model and
    // its policy's JSON format, unchanged.
    const model = chat?.model ?? settings.model;
    const site: ProviderFailureSite = {
      operation,
      purpose: args.purpose,
      batch: batchFromPurpose(args.purpose),
      attempt,
    };
    const template: ProviderAttemptReceipt = {
      attempt_id: "",
      operation,
      purpose: args.purpose,
      batch: site.batch,
      attempt,
      transport_retry: 0,
      provider: DEEPSEEK_PROVIDER,
      model,
      policy: policy.name,
      temperature: policy.thinking === "disabled" ? policy.temperature : null,
      max_tokens: maxOutputTokens,
      dispatched: false,
      duration_ms: null,
      finish_reason: null,
      prompt_tokens: null,
      completion_tokens: null,
      reasoning_tokens: null,
      // Not dispatched: nothing was spent, which is known rather than assumed.
      cost_usd: 0,
      pricing_basis: providerConfig.pricing_basis,
      outcome: "PROVIDER_NOT_CONFIGURED",
    };
    const receiptFor = (transportRetry: number): ProviderAttemptReceipt => ({
      ...template,
      attempt_id: randomUUID(),
      transport_retry: transportRetry,
    });
    const refuse = (
      base: ProviderAttemptReceipt,
      error: ProviderRequestError | TaskValidationError | BudgetExhaustedError,
    ) => {
      error.site = site;
      record(args, { ...base, outcome: refusalOutcome(error, base.outcome) });
      return error;
    };
    if (!settings.apiKey) {
      throw refuse(
        receiptFor(0),
        new ProviderRequestError("Missing required LLM configuration: DEEPSEEK_API_KEY"),
      );
    }
    const pricing = pricingFor(providerConfig, model);
    if (!pricing) {
      throw refuse(
        receiptFor(0),
        new TaskValidationError(
          `${chat ? "model" : "DEEPSEEK_MODEL"} ${model} has no configured pricing; not dispatched`,
        ),
      );
    }
    // A token is at least one UTF-8 byte, so the prompt bytes bound its tokens;
    // the chat template adds a fixed number of role and separator tokens.
    const inputBound =
      Buffer.byteLength(args.systemPrompt, "utf8") +
      Buffer.byteLength(userPrompt, "utf8") +
      CHAT_TEMPLATE_TOKENS;
    const reservation =
      (inputBound * pricing.input_per_mtok + maxOutputTokens * pricing.output_per_mtok) / 1_000_000;
    const body = JSON.stringify({
      model,
      messages: [
        { role: "system", content: args.systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: maxOutputTokens,
      ...(chat ? chatRequestFields(policy, chat) : policyRequestFields(policy)),
      stream: false,
    });

    /** One dispatch. Returns the usable reply, or a recorded failure. */
    const dispatchOnce = async (transportRetry: number): Promise<Attempt | FailedDispatch> => {
      const base = receiptFor(transportRetry);
      let spendEntryId = "";
      // Every dispatch, retries included, is reserved before it is sent: a
      // retry is a real request that the provider may charge.
      try {
        spendEntryId = await reserveSpend(
          ledgerDir,
          siteIds,
          args,
          settings.ceilings,
          reservation,
          now(),
          operation,
        );
      } catch (error) {
        if (error instanceof BudgetExhaustedError) throw refuse(base, error);
        throw refuse(
          base,
          new SpendLedgerIoError(
            `Direct spend ledger I/O failed for ${operation} (${
              error instanceof Error ? error.message : String(error)
            }); not dispatched`,
          ),
        );
      }
      // From here the request is dispatched. A transport failure leaves the
      // provider's charge unknown, so its cost is null, not 0.
      const dispatched: ProviderAttemptReceipt = { ...base, dispatched: true, cost_usd: null };
      const started = clock();
      const elapsed = () => Math.max(0, Math.round(clock() - started));
      const failed = (
        message: string,
        retryable: boolean,
        hint: number | null = null,
        providerStatus: number | null = null,
      ): FailedDispatch => {
        record(args, { ...dispatched, duration_ms: elapsed(), outcome: "TRANSPORT_ERROR" });
        const error =
          providerStatus === 401 || providerStatus === 403
            ? new DeepSeekProviderAuthError(message)
            : new DeepSeekTransportError(message);
        error.retryable = retryable;
        // 402 "insufficient balance": the account must be topped up first.
        if (providerStatus === 402) error.providerFault = "configuration";
        error.site = site;
        return { error, retryable, retryAfterMs: hint };
      };
      let response: Response;
      try {
        response = await transport(`${settings.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${settings.apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body,
          signal: chat?.signal
            ? AbortSignal.any([AbortSignal.timeout(LLM_PROVIDER_TIMEOUT_MS), chat.signal])
            : AbortSignal.timeout(LLM_PROVIDER_TIMEOUT_MS),
        });
      } catch (error) {
        // Timeout and network failures are transient by nature; a caller's
        // own cancellation is not, and is never retried.
        return failed(
          `DeepSeek request failed for ${operation} (${error instanceof Error ? error.name : "error"})`,
          chat?.signal?.aborted !== true,
        );
      }
      if (!response.ok) {
        // Release the error body so a retry does not leave this connection
        // pinned until the body completes or the request deadline fires.
        await response.body?.cancel().catch(() => undefined);
        return failed(
          `DeepSeek HTTP ${response.status} for ${operation}`,
          isRetryableStatus(response.status),
          retryAfterMs(response),
          response.status,
        );
      }
      let completion: Completion;
      try {
        completion = (await response.json()) as Completion;
      } catch {
        return failed(`DeepSeek returned a non-JSON body for ${operation}`, true);
      }
      const durationMs = elapsed();
      const choice = completion.choices?.[0];
      const content = choice?.message?.content ?? "";
      const promptTokens = reportedCount(completion.usage?.prompt_tokens);
      const completionTokens = reportedCount(completion.usage?.completion_tokens);
      const reasoningTokens = reportedCount(
        completion.usage?.completion_tokens_details?.reasoning_tokens,
      );
      const outputTokens = completionTokens ?? 0;
      const measured: ProviderAttemptReceipt = {
        ...dispatched,
        duration_ms: durationMs,
        finish_reason: choice?.finish_reason ?? null,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        reasoning_tokens: reasoningTokens,
        cost_usd: attemptCost(providerConfig, model, promptTokens, completionTokens),
        outcome: "OK",
      };
      if (measured.cost_usd !== null) {
        // Usage-priced actual cost, for the per-build summary; caps stay on the reservation.
        try {
          settleDirectSpend({
            dir: ledgerDir,
            entryId: spendEntryId,
            usd: measured.cost_usd,
            basis: "usage_priced",
            now: now(),
          });
        } catch {
          // A summary that cannot be settled shows the call as unsettled; the reply stands.
        }
      }
      const truncated =
        isTruncatedFinish(choice?.finish_reason, outputTokens, maxOutputTokens) ||
        isIncompleteFinish(choice?.finish_reason);
      if (!truncated && content.trim() === "") {
        // finish_reason is `stop` here (anything else is truncated). The
        // provider charged for it, so it is priced like any other reply.
        record(args, { ...measured, outcome: "BLANK_REPLY" });
        const error = new DeepSeekBlankReplyError(
          `DeepSeek returned blank JSON-mode content with finish_reason stop for ${operation}`,
        );
        error.site = site;
        return { error, retryable: true, retryAfterMs: null };
      }
      if (args.callCounter) args.callCounter.value += 1;
      args.recorder?.attributeOperationCall({
        operation,
        purpose: args.purpose,
        attempt,
        descriptorRequiresSearch: false,
        decisions: [
          {
            taskId: measured.attempt_id,
            provider: DEEPSEEK_PROVIDER,
            model,
            searchRequired: false,
            searchPolicySource: "EXPLICIT",
            outcome: "SUCCESS",
          } as never,
        ],
        response: { provider: DEEPSEEK_PROVIDER },
      });
      if (truncated && chat?.truncationIsError === false) {
        // A chat reply that did not finish is returned, recorded as cut; the
        // LLM port records its billed usage, then refuses it if it was to be parsed.
        return { content, receipt: { ...measured, outcome: "OUTPUT_TRUNCATED" } };
      }
      if (truncated) {
        record(args, { ...measured, outcome: "OUTPUT_TRUNCATED" });
        throw new DeepSeekOutputTruncatedError({
          site,
          maxOutputTokens,
          outputTokens,
          promptTokens,
          reasoningTokens,
          finishReason: choice?.finish_reason,
          responseLength: content.length,
          policy: policy.name,
        });
      }
      return { content, receipt: measured };
    };

    const retry = providerConfig.transport_retry;
    for (let transportRetry = 0; ; transportRetry += 1) {
      const result = await dispatchOnce(transportRetry);
      if (!("error" in result)) return result;
      if (!result.retryable || transportRetry >= retry.max_retries) throw result.error;
      await sleep(transportBackoffMs(retry, transportRetry, result.retryAfterMs));
      if (chat?.signal?.aborted) throw result.error;
    }
  }

  /** Validate one reply and record its attempt with the schema outcome. */
  function settle<T>(
    args: BuildIntelligenceLlmArgs<T>,
    result: Attempt,
  ): { ok: true; value: T } | { ok: false; error: unknown } {
    let outcome: ProviderAttemptOutcome = "OK";
    try {
      const value = args.validate(parseJsonFromLlm(result.content));
      return { ok: true, value };
    } catch (error) {
      outcome = "SCHEMA_INVALID";
      return { ok: false, error };
    } finally {
      record(args as BuildIntelligenceLlmArgs<unknown>, { ...result.receipt, outcome });
    }
  }

  return { complete, settle, record };
}

export function createDeepSeekBuildIntelligenceLlm(
  options?: DeepSeekClientOptions,
): BuildIntelligenceLlm {
  const { complete, settle } = createDeepSeekCore(options);
  const client: BuildIntelligenceLlm = {
    async strategizeJson(args) {
      return client.executePolicyJson("SEO_CONTENT_BLUEPRINT", args);
    },
    async executePolicyJson(operation, args) {
      const policy = providerPolicyFor(operation);
      if (!policy) {
        const error = new TaskValidationError(
          `operation ${String(operation)} has no DeepSeek provider policy; not dispatched`,
        );
        error.site = {
          operation: String(operation),
          purpose: args.purpose,
          batch: batchFromPurpose(args.purpose),
          attempt: "initial",
        };
        throw error;
      }
      const repairAttempts = args.schemaRepairAttempts ?? 1;
      const requested = args.expectedOutputTokens ?? DEFAULT_OUTPUT_TOKENS[operation] ?? 2_500;
      const maxOutputTokens = Math.min(OUTPUT_CEILING, Math.max(1, requested));
      const unknownArgs = args as BuildIntelligenceLlmArgs<unknown>;
      const first = settle(
        args,
        await complete(operation, policy, unknownArgs, args.userPrompt, maxOutputTokens, "initial"),
      );
      if (first.ok) return first.value;
      // The validator's own error is rethrown unchanged: callers tell a failed
      // validation from a failed call by its identity.
      if (repairAttempts === 0) throw first.error;
      const reason = first.error instanceof Error ? first.error.message : String(first.error);
      const repairPrompt = `${args.userPrompt}\n\n---\nYour previous response was rejected: ${reason}\nRespond again with ONLY a single valid JSON value. No prose, no markdown fences.`;
      const second = settle(
        args,
        await complete(operation, policy, unknownArgs, repairPrompt, maxOutputTokens, "repair"),
      );
      if (second.ok) return second.value;
      throw second.error;
    },
  };
  return client;
}

/**
 * One chat-completions call for the LLM port (ADR-0018): the same dispatch,
 * transport retry, spend reservation and attempt receipts as the build
 * operations, with the model, output format, thinking mode and temperature
 * taken from the call's task profile. The model must be priced in the DeepSeek
 * provider configuration, or the call is refused before dispatch. No content
 * repair happens here; the port owns that.
 */
export function createDeepSeekChat(
  options?: DeepSeekClientOptions,
): (call: DeepSeekChatCall) => Promise<DeepSeekChatResult> {
  const { complete, record } = createDeepSeekCore(options);
  return async (call) => {
    const args: BuildIntelligenceLlmArgs<unknown> = {
      clientId: call.clientId,
      module: call.module,
      purpose: call.purpose,
      systemPrompt: call.systemPrompt,
      userPrompt: call.userPrompt,
      validate: (value) => value,
      recorder: call.recorder,
      buildId: call.buildId,
    };
    const policy: DeepSeekProviderPolicy = {
      name: call.policyName,
      responseFormat: "json_object",
      thinking: call.thinking,
      temperature: call.temperature ?? null,
    };
    const result = await complete(
      call.operation,
      policy,
      args,
      call.userPrompt,
      call.maxOutputTokens,
      call.attempt,
      {
        model: call.model,
        responseFormat: call.responseFormat ?? null,
        // A cut reply is returned, its receipt marked OUTPUT_TRUNCATED, so the
        // caller can record the billed usage before it refuses the reply.
        truncationIsError: false,
        signal: call.signal,
      },
    );
    record(args, result.receipt);
    return {
      content: result.content,
      finishReason: result.receipt.finish_reason,
      promptTokens: result.receipt.prompt_tokens,
      completionTokens: result.receipt.completion_tokens,
      reasoningTokens: result.receipt.reasoning_tokens,
      costUsd: result.receipt.cost_usd,
      incomplete: result.receipt.outcome === "OUTPUT_TRUNCATED",
    };
  };
}

let singleton: BuildIntelligenceLlm | undefined;

export function getDeepSeekBuildIntelligenceLlm(): BuildIntelligenceLlm {
  singleton ??= createDeepSeekBuildIntelligenceLlm();
  return singleton;
}
