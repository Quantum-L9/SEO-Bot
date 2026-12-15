/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 10 independent audit of SEO-Bot PR #214 (head 6427a30), build
 * economics, against docs/campaign-10/BUILD_ECONOMICS_SPEC.md. No provider call.
 * The auditor adds tests only; the builder repairs the cause.
 */

import { describe, expect, it } from "vitest";
import { estimateDataForSeoCostUsd } from "../../src/services/dataforseo.js";

const ORGANIC = "/serp/google/organic/live/advanced";
const BASE = 0.002;

describe("AUDIT-214-1: the organic SERP estimate is an upper bound for every documented operator use", () => {
  // DataForSEO's official pricing (https://dataforseo.com/pricing/google-serp/google-organic-serp-api,
  // read 2026-12-05) bills search operators "x5 base price per operator used".
  // organicTaskUsd() multiplies by 5 once, whatever the number of operators, so
  // a keyword with two operators is reserved at 5x base while it is billed at
  // least 10x. The reservation is the per-build ceiling's only guard before
  // dispatch, so an under-estimate lets actual spend exceed the ceiling.
  it("one operator is 5x base", () => {
    expect(
      estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "site:example.com crm", depth: 10 }]),
    ).toBe(BASE * 5);
  });

  it("two operators are reserved at no less than 2 x 5x base", () => {
    const usd = estimateDataForSeoCostUsd(ORGANIC, [
      { keyword: "site:example.com intitle:crm", depth: 10 },
    ]);
    expect(usd).not.toBeNull();
    expect(usd ?? 0).toBeGreaterThanOrEqual(BASE * 10 - 1e-12);
  });
});
