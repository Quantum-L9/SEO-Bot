/* L9_META
 * layer: module
 * role: llm_port_adapter
 * status: active
 *
 * Default LLM port adapter: DeepSeek direct (ADR-0018, campaign 8 D1). It owns
 * no HTTP client. Each call is one `createDeepSeekChat` call: the build path's
 * transport (ADR-0017), with its bounded transport retry, per-dispatch spend
 * reservation and attempt receipts. This adapter maps a port call onto it and
 * the transport's typed failures onto the port's.
 */

import {
  BudgetExhaustedError,
  type DeepSeekChatCall,
  type DeepSeekChatResult,
  DeepSeekTransportError,
} from "../../build-intelligence/deepseek-llm.js";
import { LlmOutputTruncatedError } from "../../services/llm-parse.js";
import { LlmSpendRefusedError, LlmTransportError } from "../errors.js";
import type { LlmProviderAdapter, ProviderCall, ProviderReply } from "../types.js";

/** The shared DeepSeek transport, as `createDeepSeekChat` returns it. */
export type DeepSeekChat = (call: DeepSeekChatCall) => Promise<DeepSeekChatResult>;

/** Recorded as the receipt's policy name for a port call. */
export function profilePolicyName(profile: string, thinking: "enabled" | "disabled"): string {
  return `profile:${profile}/thinking-${thinking}@1`;
}

export function createDeepSeekAdapter(chat: DeepSeekChat): LlmProviderAdapter {
  return {
    provider: "deepseek",
    async complete(call: ProviderCall): Promise<ProviderReply> {
      const thinking = call.parameters.thinking ?? "disabled";
      let result: DeepSeekChatResult;
      try {
        result = await chat({
          operation: `profile:${call.profile}`,
          policyName: profilePolicyName(call.profile, thinking),
          model: call.model,
          clientId: call.clientId,
          module: call.module,
          purpose: call.purpose,
          systemPrompt: call.systemPrompt,
          userPrompt: call.userPrompt,
          maxOutputTokens: call.maxOutputTokens,
          responseFormat: call.output === "json" ? "json_object" : undefined,
          thinking,
          temperature: call.parameters.temperature,
          attempt: call.attempt,
          recorder: call.recorder,
          signal: call.signal,
        });
      } catch (error) {
        // A cut JSON reply keeps its typed identity: never parsed, never repaired.
        if (error instanceof LlmOutputTruncatedError) throw error;
        if (error instanceof BudgetExhaustedError) {
          throw new LlmSpendRefusedError(call.clientId, error.message);
        }
        if (error instanceof DeepSeekTransportError) {
          throw new LlmTransportError("deepseek", error.message);
        }
        // Pre-dispatch refusals of the transport (missing key, unpriced model,
        // spend ledger I/O, invalid provider configuration) and anything else:
        // not model output, so typed as a provider fault without the reply.
        const code = (error as { code?: unknown }).code;
        throw new LlmTransportError(
          "deepseek",
          `DeepSeek call refused for profile ${call.profile} (${
            typeof code === "string" ? code : error instanceof Error ? error.name : "error"
          })`,
        );
      }
      return {
        content: result.content,
        model: call.model,
        finishReason: result.finishReason,
        inputTokens: result.promptTokens,
        outputTokens: result.completionTokens,
        reasoningTokens: result.reasoningTokens,
        costUsd: result.costUsd,
        incomplete: result.incomplete,
      };
    },
  };
}
