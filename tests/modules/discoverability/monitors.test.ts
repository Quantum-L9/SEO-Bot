/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Rank and AI-citation monitoring against recorded fixtures. Rankings run
 * through the real DataForSeoClient with axios replaced by a recorded SERP
 * response; citations run through a fake AnswerEngineObservationPort. No paid
 * call is made.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({
  default: {
    post,
    isAxiosError: (e: unknown) => typeof e === "object" && e !== null && "isAxiosError" in e,
  },
}));
vi.mock("../../../src/core/config.js", () => ({
  getConfig: () => ({
    DATAFORSEO_LOGIN: "login",
    DATAFORSEO_PASSWORD: "pass",
    DATAFORSEO_TIMEOUT_MS: 90_000,
  }),
}));
vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import type { AnswerEngineObservationPort } from "../../../src/modules/aeo-geo/answer-engine-port.js";
import { monitorAiCitations } from "../../../src/modules/aeo-geo/discoverability-citations.js";
import { monitorProductionOriginRankings } from "../../../src/modules/serp-intelligence/discoverability-monitor.js";
import { DataForSeoClient } from "../../../src/services/dataforseo.js";

/** Recorded-shape DataForSEO organic/live/advanced response (fixture, not a live capture). */
function serpFixture(items: Array<{ url: string; rank: number }>) {
  return {
    data: {
      status_code: 20000,
      tasks: [
        {
          status_code: 20000,
          result: [
            {
              item_types: ["organic"],
              items: items.map((i) => ({
                type: "organic",
                url: i.url,
                rank_absolute: i.rank,
                title: "t",
                description: "d",
              })),
            },
          ],
        },
      ],
    },
  };
}

beforeEach(() => post.mockReset());

describe("rank monitoring — production origin", () => {
  it("flags a keyword whose ranking URL is on a stale host of the client domain", async () => {
    post
      .mockResolvedValueOnce(serpFixture([{ url: "https://www.site.example/services", rank: 3 }]))
      .mockResolvedValueOnce(serpFixture([{ url: "https://site.example/old-page", rank: 5 }]));
    const result = await monitorProductionOriginRankings(
      "https://www.site.example",
      ["crm consulting", "revops partner"],
      5,
      new DataForSeoClient(),
    );
    expect(result.observations).toEqual([
      {
        keyword: "crm consulting",
        position: 3,
        url: "https://www.site.example/services",
        onProductionOrigin: true,
      },
      {
        keyword: "revops partner",
        position: 5,
        url: "https://site.example/old-page",
        onProductionOrigin: false,
      },
    ]);
    expect(result.offOriginRankings.map((o) => o.keyword)).toEqual(["revops partner"]);
  });

  it("respects the keyword cap: never more DataForSEO queries than maxKeywords", async () => {
    post.mockResolvedValue(serpFixture([]));
    const result = await monitorProductionOriginRankings(
      "https://www.site.example",
      ["a", "b", "c", "d"],
      2,
      new DataForSeoClient(),
    );
    expect(post).toHaveBeenCalledTimes(2);
    expect(result.observations.map((o) => o.onProductionOrigin)).toEqual([null, null]);
  });
});

function fakePort(
  configured: boolean,
  citations: Record<string, string[]>,
): AnswerEngineObservationPort & { observe: ReturnType<typeof vi.fn> } {
  return {
    engine: "perplexity",
    isConfigured: () => configured,
    observe: vi.fn(async (query: string) => ({ content: "", citations: citations[query] ?? [] })),
  };
}

describe("AI-citation monitoring — production origin", () => {
  it("sends nothing when the answer engine is not configured", async () => {
    const port = fakePort(false, {});
    expect(await monitorAiCitations("https://www.site.example", ["q"], 5, port)).toEqual({
      status: "not_configured",
      engine: "perplexity",
    });
    expect(port.observe).not.toHaveBeenCalled();
  });

  it("separates production-origin citations from citations of declared client hosts", async () => {
    const port = fakePort(true, {
      "best crm consultants": ["https://www.site.example/crm", "https://competitor.example/"],
      "revops help": [
        "https://site.vercel.app/revops",
        "https://legacy.example/x",
        "https://site.example/old",
      ],
    });
    const result = await monitorAiCitations(
      "https://www.site.example",
      ["best crm consultants", "revops help", "dropped"],
      2,
      port,
      ["legacy.example"],
    );
    expect(port.observe).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      status: "observed",
      engine: "perplexity",
      origin: "https://www.site.example",
      observations: [
        { query: "best crm consultants", citedProductionOrigin: true, offOriginCitations: [] },
        {
          query: "revops help",
          citedProductionOrigin: false,
          offOriginCitations: ["https://legacy.example/x", "https://site.example/old"],
        },
      ],
    });
  });

  it("never attributes an unrelated host on a shared public suffix to the client", async () => {
    const port = fakePort(true, {
      q: ["https://competitor.co.uk/", "https://other-tenant.vercel.app/"],
    });
    const result = await monitorAiCitations("https://www.client.co.uk", ["q"], 5, port, [
      "client.vercel.app",
    ]);
    expect(result.status === "observed" && result.observations[0]?.offOriginCitations).toEqual([]);
  });

  it("reports a query the engine could not answer as unobserved and goes on", async () => {
    const port = fakePort(true, { ok: ["https://www.site.example/"] });
    port.observe.mockRejectedValueOnce(new Error("upstream 503"));
    expect(await monitorAiCitations("https://www.site.example", ["bad", "ok"], 5, port)).toEqual({
      status: "observed",
      engine: "perplexity",
      origin: "https://www.site.example",
      observations: [{ query: "ok", citedProductionOrigin: true, offOriginCitations: [] }],
      unobserved: [{ query: "bad", reason: "upstream 503" }],
    });
  });
});
