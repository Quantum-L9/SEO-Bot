/* L9_META
 * layer: module
 * role: build_intelligence
 * status: active
 */

/**
 * The one classification of "this model call failed for a reason that is not
 * evidence about the model's output", shared by the blueprint producer, the
 * structured-content producer and the semantic judge. A caller that sees one
 * rethrows it unchanged: it is never folded into a schema failure, never
 * relabelled as invalid content, and never spends a bounded repair.
 *
 * Every direct DeepSeek failure is recognised by its base class, so a new
 * subclass cannot be missed by a list nobody updated. Router-plane failures
 * are recognised by name, because this module imports nothing from the Router
 * (L2-S6-001).
 */

import { LlmOutputTruncatedError } from "../services/llm-parse.js";
import { BudgetExhaustedError, ProviderRequestError, TaskValidationError } from "./deepseek-llm.js";

/** Router-plane failures: refused, timed out, circuit open, budget, descriptor. */
const ROUTER_FAILURE_NAMES: ReadonlySet<string> = new Set([
  "ProviderRequestError",
  "CircuitOpenError",
  "BudgetExhaustedError",
  "BudgetReservationError",
  "DailyBudgetExhaustedError",
  "UnsupportedCapabilityCombinationError",
  "TaskValidationError",
  "UnsafeImageUrlError",
]);

/**
 * True for a provider, credential, budget, spend-ledger, configuration or
 * circuit failure, and for a reply that did not finish: an incomplete reply is
 * never parsed, and a repair under the same cap would be cut the same way.
 */
export function isTerminalLlmFailure(error: unknown): boolean {
  if (
    // DeepSeek transport, credential, blank reply, spend ledger I/O, configuration.
    error instanceof ProviderRequestError ||
    error instanceof BudgetExhaustedError ||
    error instanceof TaskValidationError ||
    error instanceof LlmOutputTruncatedError
  ) {
    return true;
  }
  return error instanceof Error && ROUTER_FAILURE_NAMES.has(error.name);
}
