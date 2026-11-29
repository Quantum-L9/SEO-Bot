/* L9_META
 * layer: module
 * role: llm_port
 * status: active
 *
 * Named task profiles (ADR-0018). Module logic names one of these and nothing
 * else: which provider and model serve a profile is configuration
 * (`profile-config.ts`), changeable without a code change.
 */

export const LLM_PROFILES = [
  /** SERP intelligence: gap extraction, surpass plan, weekly summary. */
  "serp-analysis",
  /** Link building: prospect relevance scoring and outreach pitch drafting. */
  "link-prospecting",
  /** Behaviour intelligence: weekly insights and UX recommendations. */
  "behavior-recommendations",
  /** AEO/GEO content: conversational query generation and FAQ optimization. */
  "aeo-content",
  /** Intelligence plane: rank the remedies an evidence pack permits (ADR-0016). */
  "plan-synthesis",
] as const;

export type LlmProfileId = (typeof LLM_PROFILES)[number];

export function isLlmProfileId(value: string): value is LlmProfileId {
  return (LLM_PROFILES as readonly string[]).includes(value);
}
