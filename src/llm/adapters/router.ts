/* L9_META
 * layer: module
 * role: llm_port_adapter
 * status: active
 *
 * Optional LLM-Router adapter (ADR-0018, campaign 8 D1). It exists only for a
 * profile the configuration maps to the router, and only when both router keys
 * are configured: `@quantum-l9/llm-router` is imported dynamically on the first
 * such call, so a process with no router key never loads or constructs it.
 */

import type { BudgetConfig, L9LLMRouter } from "@quantum-l9/llm-router";
import { LlmTransportError } from "../errors.js";
import type { LlmProviderAdapter, ProviderCall, ProviderReply } from "../types.js";

export interface RouterAdapterOptions {
  openrouterApiKey: string;
  perplexityApiKey: string;
  budget: BudgetConfig;
  providerTimeoutMs: number;
  /**
   * Runs before every router dispatch. The router's own budget covers monthly,
   * weekly and global ceilings; the hard daily cap LlmService enforced is
   * applied here (throw to refuse; nothing is sent).
   */
  beforeDispatch?: (clientId: string) => Promise<void>;
  /** Test seam: supplies the router module instead of the dynamic import. */
  loadRouterModule?: () => Promise<Pick<typeof import("@quantum-l9/llm-router"), "L9LLMRouter">>;
}

/** Errors the router raises for budget refusal keep their identity for callers. */
function isRouterBudgetRefusal(error: unknown): boolean {
  return error instanceof Error && error.name === "BudgetExhaustedError";
}

export function createRouterAdapter(options: RouterAdapterOptions): LlmProviderAdapter {
  let router: Promise<L9LLMRouter> | null = null;
  const load = options.loadRouterModule ?? (() => import("@quantum-l9/llm-router"));

  function getRouter(): Promise<L9LLMRouter> {
    router ??= load().then(
      ({ L9LLMRouter: Router }) =>
        new Router({
          perplexityApiKey: options.perplexityApiKey,
          openrouterApiKey: options.openrouterApiKey,
          appName: "L9-SEO-Bot",
          budget: options.budget,
          providerTimeoutMs: options.providerTimeoutMs,
        }),
    );
    return router;
  }

  return {
    provider: "router",
    async initClient(clientId: string): Promise<void> {
      await (await getRouter()).initClient(clientId);
    },
    async complete(call: ProviderCall): Promise<ProviderReply> {
      if (!call.routerClass) {
        throw new LlmTransportError("router", `profile ${call.profile} has no router class`);
      }
      await options.beforeDispatch?.(call.clientId);
      const instance = await getRouter();
      // Idempotent: keeps the client's persisted budget state, as LlmService did.
      await instance.initClient(call.clientId);
      try {
        const response = await instance.execute(
          {
            clientId: call.clientId,
            // The configuration declares these as the router's own enum values.
            type: call.routerClass.task_type as never,
            complexity: call.routerClass.complexity as never,
            expectedOutputTokens: call.maxOutputTokens,
            requiresReasoning: call.routerClass.requires_reasoning,
            description: call.purpose,
          },
          call.systemPrompt,
          call.userPrompt,
          { signal: call.signal },
        );
        return {
          content: response.content,
          model: response.model,
          finishReason: response.finishReason ?? null,
          inputTokens: response.inputTokens,
          outputTokens: response.outputTokens,
          reasoningTokens: null,
          costUsd: response.cost,
        };
      } catch (error) {
        // A budget refusal is the router's verdict, not a transport fault.
        if (isRouterBudgetRefusal(error)) throw error;
        throw new LlmTransportError(
          "router",
          `LLM-Router call failed for profile ${call.profile} (${
            error instanceof Error ? error.name : "error"
          })`,
        );
      }
    },
  };
}
