/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/** The semantic-judge enforcement setting (ADR-0019; campaign 8 lane SB-2b, D7). */

import { afterEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("../../src/core/config.js", () => ({ getConfig: () => config.value }));

import {
  DEFAULT_JUDGE_ENFORCEMENT,
  judgeEnforcement,
  resetJudgeEnforcementForTests,
} from "../../src/build-intelligence/judge-enforcement.js";

describe("judge enforcement setting (ADR-0019; read through the config gateway)", () => {
  afterEach(() => {
    resetJudgeEnforcementForTests();
    config.value = {};
  });

  it("reads the validated SEO_BOT_JUDGE_ENFORCEMENT from getConfig()", () => {
    config.value = { SEO_BOT_JUDGE_ENFORCEMENT: "blocking" };
    expect(judgeEnforcement()).toBe("blocking");
  });

  it("is advisory by default", () => {
    config.value = { SEO_BOT_JUDGE_ENFORCEMENT: "advisory" };
    expect(judgeEnforcement()).toBe("advisory");
    resetJudgeEnforcementForTests();
    config.value = {};
    expect(judgeEnforcement()).toBe(DEFAULT_JUDGE_ENFORCEMENT);
  });

  it("is read once per process", () => {
    config.value = { SEO_BOT_JUDGE_ENFORCEMENT: "blocking" };
    expect(judgeEnforcement()).toBe("blocking");
    config.value = { SEO_BOT_JUDGE_ENFORCEMENT: "advisory" };
    expect(judgeEnforcement()).toBe("blocking");
  });
});
