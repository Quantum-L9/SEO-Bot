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
 * The setting is read once from `SEO_BOT_JUDGE_ENFORCEMENT`. An unset or empty
 * value is `advisory`; any other value than the two names is a configuration
 * error, never a silent fallback.
 */

export const JUDGE_ENFORCEMENT_ENV = "SEO_BOT_JUDGE_ENFORCEMENT" as const;

export const JUDGE_ENFORCEMENT_MODES = ["advisory", "blocking"] as const;
export type JudgeEnforcement = (typeof JUDGE_ENFORCEMENT_MODES)[number];

export const DEFAULT_JUDGE_ENFORCEMENT: JudgeEnforcement = "advisory";

/** The configured value is neither `advisory` nor `blocking`. */
export class JudgeEnforcementConfigError extends Error {
  readonly code = "JUDGE_ENFORCEMENT_CONFIG_INVALID";
  constructor(readonly value: string) {
    super(
      `${JUDGE_ENFORCEMENT_ENV}="${value}" is not a judge enforcement mode; ` +
        `expected one of ${JUDGE_ENFORCEMENT_MODES.join(", ")}`,
    );
    this.name = "JudgeEnforcementConfigError";
  }
}

function isJudgeEnforcement(value: string): value is JudgeEnforcement {
  return (JUDGE_ENFORCEMENT_MODES as readonly string[]).includes(value);
}

/** Parse one environment, without caching. */
export function parseJudgeEnforcement(env: NodeJS.ProcessEnv = process.env): JudgeEnforcement {
  const raw = env[JUDGE_ENFORCEMENT_ENV];
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "") return DEFAULT_JUDGE_ENFORCEMENT;
  if (!isJudgeEnforcement(value)) throw new JudgeEnforcementConfigError(raw ?? "");
  return value;
}

let cached: JudgeEnforcement | undefined;

/**
 * The process's judge enforcement, read from the environment on first use and
 * kept for the life of the process: one run never changes mode half way.
 */
export function judgeEnforcement(): JudgeEnforcement {
  cached ??= parseJudgeEnforcement();
  return cached;
}

/** Test seam: forget the cached value so the next read sees the environment. */
export function resetJudgeEnforcementForTests(): void {
  cached = undefined;
}
