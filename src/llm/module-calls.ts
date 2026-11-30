/* L9_META
 * layer: module
 * role: llm_port
 * status: active
 *
 * The two call shapes the SEO modules use, on the LLM port (ADR-0018). They
 * carry over `LlmService.extractJson` and `LlmService.generateContent` as they
 * were (same system prompt, same output caps, same usage tier, no repair), with
 * a task profile in place of the router's task type and complexity.
 */

import { getLlmPort } from "./index.js";
import type { LlmProfileId } from "./profiles.js";
import type { LlmUsageTier } from "./types.js";

export interface ModuleCallContext {
  clientId: string;
  module: string;
  purpose: string;
}

const EXTRACTOR_SYSTEM_PROMPT =
  "You are a precise data extractor. Always respond with valid JSON only. No markdown fences.";

/** Output caps `LlmService` used for these shapes. */
export const EXTRACT_JSON_OUTPUT_TOKENS = 1000;
export const GENERATE_TEXT_OUTPUT_TOKENS = 3000;

/**
 * JSON extraction: parsed, not schema-validated, never repaired. The reply may
 * be an array, so the provider is asked for text and the reply is parsed; a
 * reply that did not finish is refused before the parse.
 */
export async function extractJson<T>(
  profile: LlmProfileId,
  prompt: string,
  context: ModuleCallContext,
): Promise<T> {
  return getLlmPort().completeJson<T>(
    {
      profile,
      ...context,
      systemPrompt: EXTRACTOR_SYSTEM_PROMPT,
      userPrompt: prompt,
      maxOutputTokens: EXTRACT_JSON_OUTPUT_TOKENS,
      usageTier: "fast",
    },
    { validate: (value) => value as T, replyShape: "any" },
  );
}

/** Free-text generation. */
export async function generateText(
  profile: LlmProfileId,
  systemPrompt: string,
  userPrompt: string,
  context: ModuleCallContext,
  options: { usageTier?: LlmUsageTier } = {},
): Promise<string> {
  const response = await getLlmPort().complete({
    profile,
    ...context,
    systemPrompt,
    userPrompt,
    output: "text",
    maxOutputTokens: GENERATE_TEXT_OUTPUT_TOKENS,
    usageTier: options.usageTier ?? "standard",
  });
  return response.content;
}
