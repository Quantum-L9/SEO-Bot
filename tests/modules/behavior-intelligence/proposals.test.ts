/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/** Page-fix recommendations are site changes: recorded as proposals, never as done. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const inserted = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const pending = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/config.js", () => ({ getConfig: () => ({}) }));
vi.mock("../../../src/llm/module-calls.js", () => ({ extractJson: vi.fn() }));
vi.mock("../../../src/core/database/index.js", async () => ({
  schema: await import("../../../src/core/database/schema-extensions.js"),
  getDb: () => ({
    select: () => ({ from: () => ({ where: async () => pending }) }),
    insert: () => ({
      values: (value: Record<string, unknown>) => {
        inserted.push(value);
        return { returning: async () => [{ id: "row-1" }] };
      },
    }),
  }),
}));

import { processRecommendations } from "../../../src/modules/behavior-intelligence/recommendations.js";

const option = (riskLevel: "low" | "medium" | "high", recommended = true) => ({
  id: "a",
  label: "Rewrite CTA copy",
  description: "Make it specific",
  riskLevel,
  reversible: true,
  recommended,
  confidence: 0.7,
});
const recommendation = (options: ReturnType<typeof option>[]) => ({
  issue: {
    pagePath: "/pricing",
    metric: "scroll_depth",
    currentValue: 0.15,
    benchmarkValue: 0.65,
    severity: "critical" as const,
    description: "Avg scroll depth is 15% (benchmark: 65%)",
  },
  options,
  aiRecommendation: "Rewrite CTA copy",
  aiRationale: "The page loses readers early",
});

beforeEach(() => {
  inserted.length = 0;
  pending.length = 0;
});

describe("processRecommendations", () => {
  it.each(["low", "medium", "high"] as const)(
    "records a %s-risk page fix as a pending proposal about its page",
    async (risk) => {
      const options = [option(risk)];
      expect(await processRecommendations("c-1", [recommendation(options)])).toEqual({
        proposed: 1,
      });
      expect(inserted).toEqual([
        expect.objectContaining({
          clientId: "c-1",
          action: "fix_scroll_depth",
          status: "pending_approval",
          // No options: the approvals page would offer each as something to approve.
          options: null,
          metadata: {
            proposalOnly: true,
            keyword: null,
            clientUrl: "/pricing",
            proposedValue: "Rewrite CTA copy: Make it specific",
            alternatives: options,
          },
        }),
      ]);
    },
  );

  it("does not repeat a fix that is already waiting, or one listed twice", async () => {
    pending.push({ action: "fix_scroll_depth", metadata: { clientUrl: "/pricing" } });
    const same = recommendation([option("low")]);
    const other = { ...same, issue: { ...same.issue, pagePath: "/about" } };
    expect(await processRecommendations("c-1", [same, other, other])).toEqual({ proposed: 1 });
    expect(inserted.map((r) => (r.metadata as { clientUrl: string }).clientUrl)).toEqual([
      "/about",
    ]);
  });

  it("records nothing without a recommended option", async () => {
    expect(await processRecommendations("c-1", [recommendation([option("low", false)])])).toEqual({
      proposed: 0,
    });
    expect(inserted).toEqual([]);
  });
});
