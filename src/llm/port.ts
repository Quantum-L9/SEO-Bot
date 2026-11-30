/* L9_META
 * layer: module
 * role: llm_port
 * status: active
 *
 * The LLM port (ADR-0018). Module logic calls `complete` / `completeJson` with
 * a task profile; the port resolves the profile to a provider and model from
 * configuration, injects memory context, writes the `llm_usage` row, refuses a
 * cut structured reply, owns the one bounded content repair, and hands one
 * logical call to the provider adapter. It never chooses a model itself.
 *
 * Spend reservation and per-attempt receipts belong to the provider side: the
 * DeepSeek adapter reuses the build path's transport, which reserves every
 * dispatch (retries included) against the spend ceilings and records one
 * receipt per dispatch; the router budgets its own calls.
 */

import {
  isTruncatedFinish,
  LlmOutputTruncatedError,
  parseJsonFromLlm,
} from "../services/llm-parse.js";
import type { OperationAttempt } from "../services/llm-run-recorder.js";
import { LlmPortError, LlmProviderNotConfiguredError } from "./errors.js";
import {
  type DeepSeekPricingLookup,
  LLM_OUTPUT_TOKEN_CEILING,
  type LlmProfileConfig,
  type ResolvedProfile,
  resolveProfile,
} from "./profile-config.js";
import type {
  LlmAdapterResolver,
  LlmRequest,
  LlmResponse,
  LlmUsageTier,
  ProviderReply,
} from "./types.js";

/**
 * Finish reasons that mean the model did not end its own reply, beyond the
 * output-cap spellings `isTruncatedFinish` already knows. A cut reply is never
 * parsed.
 */
const INTERRUPTED_FINISH_REASONS = new Set([
  "insufficient_system_resource",
  "aborted",
  "content_filter",
]);

/** One usage row, the same fields `llm_usage` has always recorded. */
export interface LlmUsageRecord {
  clientId: string;
  module: string;
  tier: LlmUsageTier;
  purpose: string;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface LlmPortDependencies {
  config: LlmProfileConfig;
  /** Pricing for a DeepSeek model, from the one DeepSeek pricing source. */
  deepseekPricing: DeepSeekPricingLookup;
  adapters: LlmAdapterResolver;
  /** Memory context appended to the system prompt. */
  hydrateMemory?: (clientId: string, request: LlmRequest) => Promise<string>;
  recordUsage?: (record: LlmUsageRecord) => Promise<void>;
  /**
   * Receives conditions the port reports but never fails a call on: a usage
   * row that could not be written, or a cost the provider did not report.
   * Defaults to `process.emitWarning`.
   */
  warn?: (message: string, detail: Record<string, unknown>) => void;
}

function defaultWarn(message: string, detail: Record<string, unknown>): void {
  process.emitWarning(`${message} ${JSON.stringify(detail)}`, { code: "LLM_PORT_WARNING" });
}

export interface LlmJsonOptions<T> {
  validate: (value: unknown) => T;
  /** 0 = no repair (default); 1 = one bounded repair after a parse/schema failure. */
  schemaRepairAttempts?: 0 | 1;
  /**
   * `object` (default) asks the provider for a JSON-object reply. `any` asks
   * for plain text and parses it, for replies whose top level is an array:
   * a provider JSON-object mode would refuse those shapes.
   */
  replyShape?: "object" | "any";
}

function incomplete(reply: ProviderReply, maxOutputTokens: number): boolean {
  if (reply.incomplete === true) return true;
  if (isTruncatedFinish(reply.finishReason, reply.outputTokens ?? 0, maxOutputTokens)) return true;
  return reply.finishReason !== null && INTERRUPTED_FINISH_REASONS.has(reply.finishReason);
}

/**
 * The cost written to `llm_usage`: the provider's figure, or for a priced model
 * whose usage was not reported, the upper bound the reservation used (prompt
 * bytes x input price + output cap x output price). Never a guessed zero.
 */
function usageCost(
  resolved: ResolvedProfile,
  reply: ProviderReply,
  promptBytes: number,
  maxOutputTokens: number,
): number | null {
  if (reply.costUsd !== null) return reply.costUsd;
  // The router reports a cost on every reply; an unpriced provider with no
  // reported cost has no honest figure, so the caller is told it is unknown.
  if (resolved.provider !== "deepseek") return null;
  return (
    (promptBytes * resolved.pricing.input_per_mtok +
      maxOutputTokens * resolved.pricing.output_per_mtok) /
    1_000_000
  );
}

export class LlmPort {
  constructor(private readonly deps: LlmPortDependencies) {}

  /**
   * Prepare per-client state in every provider the configuration maps a
   * profile to and that keeps such state (the router's persistent budget
   * account). A provider with no credential is skipped: with no router key,
   * nothing is loaded. DeepSeek spend needs no per-client set-up.
   */
  async initClient(clientId: string): Promise<void> {
    const providers = new Set(Object.values(this.deps.config.profiles).map((p) => p.provider));
    for (const provider of providers) {
      const profile = Object.entries(this.deps.config.profiles).find(
        ([, entry]) => entry.provider === provider,
      )?.[0] as LlmRequest["profile"];
      let adapter: Awaited<ReturnType<LlmAdapterResolver>>;
      try {
        adapter = await this.deps.adapters(provider, profile);
      } catch (error) {
        if (error instanceof LlmProviderNotConfiguredError) continue;
        throw error;
      }
      await adapter.initClient?.(clientId);
    }
  }

  /** The profile's provider and model, as configuration resolves them now. */
  resolve(profile: string): ResolvedProfile {
    return resolveProfile(this.deps.config, profile, this.deps.deepseekPricing);
  }

  async complete(request: LlmRequest, attempt: OperationAttempt = "initial"): Promise<LlmResponse> {
    return this.dispatch(request, attempt, request.output === "json");
  }

  /**
   * One attempt. `structured` marks a reply that will be parsed: a reply that
   * did not finish is then refused before any parse.
   */
  private async dispatch(
    request: LlmRequest,
    attempt: OperationAttempt,
    structured: boolean,
  ): Promise<LlmResponse> {
    if (!request.clientId) throw new Error("LLM request clientId is required");
    const resolved = this.resolve(request.profile);
    const maxOutputTokens = request.maxOutputTokens ?? resolved.parameters.max_output_tokens;
    if (
      !Number.isInteger(maxOutputTokens) ||
      maxOutputTokens < 1 ||
      maxOutputTokens > LLM_OUTPUT_TOKEN_CEILING
    ) {
      throw new RangeError(
        `maxOutputTokens must be an integer in 1..${LLM_OUTPUT_TOKEN_CEILING}, got ${maxOutputTokens}`,
      );
    }
    const adapter = await this.deps.adapters(resolved.provider, resolved.profile);
    const memoryContext = this.deps.hydrateMemory
      ? await this.deps.hydrateMemory(request.clientId, request)
      : "";
    const systemPrompt = `${request.systemPrompt}${memoryContext}`;
    const reply = await adapter.complete({
      profile: resolved.profile,
      model: resolved.model,
      parameters: resolved.parameters,
      routerClass: resolved.provider === "router" ? resolved.routerClass : undefined,
      clientId: request.clientId,
      module: request.module,
      purpose: request.purpose,
      systemPrompt,
      userPrompt: request.userPrompt,
      output: request.output,
      maxOutputTokens,
      attempt,
      recorder: request.recorder,
      signal: request.signal,
    });
    const promptBytes =
      Buffer.byteLength(systemPrompt, "utf8") + Buffer.byteLength(request.userPrompt, "utf8");
    const costUsd = usageCost(resolved, reply, promptBytes, maxOutputTokens);
    await this.recordUsage(request, resolved, reply, costUsd);
    if (structured && incomplete(reply, maxOutputTokens)) {
      throw new LlmOutputTruncatedError({
        operation: `profile:${resolved.profile}`,
        purpose: request.purpose,
        attempt,
        maxOutputTokens,
        outputTokens: reply.outputTokens ?? 0,
        finishReason: reply.finishReason,
        responseLength: reply.content.length,
      });
    }
    return {
      content: reply.content,
      profile: resolved.profile,
      provider: resolved.provider,
      model: reply.model || resolved.model,
      finishReason: reply.finishReason,
      inputTokens: reply.inputTokens,
      outputTokens: reply.outputTokens,
      costUsd: reply.costUsd,
    };
  }

  /**
   * A JSON reply validated by the caller. A parse or schema failure is repaired
   * at most `schemaRepairAttempts` times (0 or 1); a provider fault or a cut
   * reply is never repaired. The validator's own error is rethrown unchanged.
   */
  async completeJson<T>(
    request: Omit<LlmRequest, "output">,
    options: LlmJsonOptions<T>,
  ): Promise<T> {
    const repairs = options.schemaRepairAttempts ?? 0;
    if (repairs !== 0 && repairs !== 1) throw new Error("schemaRepairAttempts must be 0 or 1");
    const output = (options.replyShape ?? "object") === "object" ? "json" : "text";
    const first = await this.dispatch({ ...request, output }, "initial", true);
    try {
      return options.validate(parseJsonFromLlm<unknown>(first.content));
    } catch (error) {
      if (repairs === 0 || error instanceof LlmPortError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const second = await this.dispatch(
        {
          ...request,
          output,
          userPrompt:
            `${request.userPrompt}\n\n---\nYour previous response was rejected: ${reason}\n` +
            "Respond again with ONLY a single valid JSON value that satisfies the required schema. No prose, no markdown fences.",
        },
        "repair",
        true,
      );
      return options.validate(parseJsonFromLlm<unknown>(second.content));
    }
  }

  /**
   * Best effort, as `LlmService.logUsage` was: the call has already been made
   * and charged, so a failed usage write is reported, never turned into a
   * failed call that a retried job would pay for again.
   */
  private async recordUsage(
    request: LlmRequest,
    resolved: ResolvedProfile,
    reply: ProviderReply,
    costUsd: number | null,
  ): Promise<void> {
    if (!this.deps.recordUsage) return;
    const warn = this.deps.warn ?? defaultWarn;
    if (costUsd === null) {
      warn("LLM cost not reported by the provider; usage row records 0", {
        provider: resolved.provider,
        profile: resolved.profile,
        purpose: request.purpose,
      });
    }
    try {
      await this.deps.recordUsage({
        clientId: request.clientId,
        module: request.module,
        tier: request.usageTier ?? "standard",
        purpose: `[${request.module}] ${request.purpose}`,
        inputTokens: reply.inputTokens ?? 0,
        outputTokens: reply.outputTokens ?? 0,
        cost: costUsd ?? 0,
      });
    } catch (error) {
      warn("LLM usage row could not be written; the completed call stands", {
        profile: resolved.profile,
        purpose: request.purpose,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
