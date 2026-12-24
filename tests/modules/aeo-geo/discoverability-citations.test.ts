/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/** One unanswered question must not cost a citation monitor the answers it did get. */

import { describe, expect, it, vi } from "vitest";
import { monitorAiCitations } from "../../../src/modules/aeo-geo/discoverability-citations.js";

describe("monitorAiCitations", () => {
  it("reports a query the engine could not answer as unobserved and goes on", async () => {
    const observe = vi
      .fn()
      .mockRejectedValueOnce(new Error("upstream 503"))
      .mockResolvedValue({ content: "answer", citations: ["https://www.site.example/"] });
    const port = { engine: "perplexity" as const, isConfigured: () => true, observe };
    expect(await monitorAiCitations("https://www.site.example", ["bad", "ok"], 5, port)).toEqual({
      status: "observed",
      engine: "perplexity",
      origin: "https://www.site.example",
      observations: [{ query: "ok", citedProductionOrigin: true, offOriginCitations: [] }],
      unobserved: [{ query: "bad", reason: "upstream 503" }],
    });
  });
});
