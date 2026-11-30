/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Semantic-judge enforcement (ADR-0019; campaign 8 operator decision D7).
 *
 * The semantic content judge (CONTENT_VALIDATION) is an LLM. While the bots are
 * in development and under test its verdict does not stop a build: in
 * `advisory` mode (the default) its findings never fail a route and never
 * consume the route's one authored repair; they travel in the judge report.
 * `blocking` mode keeps the judge as a gate, but only an evidenced finding
 * (located, with what was observed) can fail a route. Deterministic checks are
 * not judges and block in both modes.
 *
 * The setting is `SEO_BOT_JUDGE_ENFORCEMENT`, registered in the config gateway
 * (`src/core/config.ts`): an unset or empty value is `advisory`, and any other
 * value than the two names fails configuration validation at startup, never a
 * silent fallback. It is read once per process.
 */

import { getConfig } from "../core/config.js";

export const JUDGE_ENFORCEMENT_ENV = "SEO_BOT_JUDGE_ENFORCEMENT" as const;

export const JUDGE_ENFORCEMENT_MODES = ["advisory", "blocking"] as const;
export type JudgeEnforcement = (typeof JUDGE_ENFORCEMENT_MODES)[number];

export const DEFAULT_JUDGE_ENFORCEMENT: JudgeEnforcement = "advisory";

let cached: JudgeEnforcement | undefined;

/**
 * The process's judge enforcement, read from the environment on first use and
 * kept for the life of the process: one run never changes mode half way.
 */
export function judgeEnforcement(): JudgeEnforcement {
  // The config gateway validates the value at boot (an invalid one fails
  // startup) and applies the advisory default. A config without the field is
  // a partial test double, never a validated configuration.
  cached ??= getConfig().SEO_BOT_JUDGE_ENFORCEMENT ?? DEFAULT_JUDGE_ENFORCEMENT;
  return cached;
}

/** Test seam: forget the cached value so the next read sees the configuration. */
export function resetJudgeEnforcementForTests(): void {
  cached = undefined;
}
