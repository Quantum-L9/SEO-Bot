/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/** The semantic-judge enforcement setting (ADR-0018; campaign 8 lane SB-2b, D7). */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JUDGE_ENFORCEMENT_ENV,
  JudgeEnforcementConfigError,
  judgeEnforcement,
  parseJudgeEnforcement,
  resetJudgeEnforcementForTests,
} from "../../src/build-intelligence/judge-enforcement.js";

describe("judge enforcement setting (ADR-0018)", () => {
  afterEach(() => {
    resetJudgeEnforcementForTests();
    vi.unstubAllEnvs();
  });

  it("defaults to advisory when unset or empty", () => {
    expect(parseJudgeEnforcement({})).toBe("advisory");
    expect(parseJudgeEnforcement({ [JUDGE_ENFORCEMENT_ENV]: "  " })).toBe("advisory");
  });

  it("reads blocking and advisory, ignoring case and surrounding space", () => {
    expect(parseJudgeEnforcement({ [JUDGE_ENFORCEMENT_ENV]: " Blocking " })).toBe("blocking");
    expect(parseJudgeEnforcement({ [JUDGE_ENFORCEMENT_ENV]: "advisory" })).toBe("advisory");
  });

  it("refuses any other value with a typed error instead of falling back", () => {
    expect(() => parseJudgeEnforcement({ [JUDGE_ENFORCEMENT_ENV]: "strict" })).toThrow(
      JudgeEnforcementConfigError,
    );
  });

  it("is read once per process", () => {
    vi.stubEnv(JUDGE_ENFORCEMENT_ENV, "blocking");
    resetJudgeEnforcementForTests();
    expect(judgeEnforcement()).toBe("blocking");
    vi.stubEnv(JUDGE_ENFORCEMENT_ENV, "advisory");
    expect(judgeEnforcement()).toBe("blocking");
  });
});
