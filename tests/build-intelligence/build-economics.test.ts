/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 10 build economics (SEO-Bot side). Spec:
 * docs/campaign-10/BUILD_ECONOMICS_SPEC.md. Provider transports are doubles:
 * no paid call is made.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CompetitiveLandscapeV1,
  sealIntelligenceArtifact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withProps } from "../support/with-props.js";

const post = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({
  default: {
    post,
    isAxiosError: (e: unknown) => typeof e === "object" && e !== null && "isAxiosError" in e,
  },
}));
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    DATAFORSEO_LOGIN: "login",
    DATAFORSEO_PASSWORD: "pass",
    DATAFORSEO_TIMEOUT_MS: 90_000,
    DEFAULT_CLIENT_MONTHLY_BUDGET: 200,
    DEFAULT_CLIENT_WEEKLY_CEILING: 100,
    GLOBAL_MONTHLY_HARD_CEILING: 2000,
    DAILY_SPEND_CAP: undefined,
  }),
}));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  admitBuildCeiling,
  BUILD_CEILING_HEADER,
  BUILD_SPEND_HEADER,
  BUILD_SPEND_PATH,
  parseBuildCeiling,
  registerBuildSpendReporting,
} from "../../src/build-intelligence/build-spend-admission.js";
import {
  BudgetExhaustedError,
  createDeepSeekBuildIntelligenceLlm,
} from "../../src/build-intelligence/deepseek-llm.js";
import { dataForSeoSpendGate } from "../../src/build-intelligence/provider-spend.js";
import { createSEOContentBlueprint } from "../../src/build-intelligence/seo-content-blueprint.js";
import {
  buildSpendSummary,
  type DirectSpendCeilings,
  reserveDirectSpendEntry,
  setBuildCeiling,
  settleDirectSpend,
} from "../../src/build-intelligence/spend-ledger.js";
import {
  DATAFORSEO_PRICE_TABLE,
  DataForSeoClient,
  estimateDataForSeoCostUsd,
} from "../../src/services/dataforseo.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const ROOMY: DirectSpendCeilings = { monthlyUsd: 200, weeklyUsd: 100, globalMonthlyUsd: 2000 };
const ORGANIC = "/serp/google/organic/live/advanced";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "build-economics-"));
  post.mockReset();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function serpResponse(cost?: number) {
  return {
    data: {
      status_code: 20000,
      ...(cost !== undefined ? { cost } : {}),
      tasks: [
        {
          status_code: 20000,
          result: [{ datetime: "2026-12-04 12:00:00 +00:00", item_types: [], items: [] }],
        },
      ],
    },
  };
}

const transient = () =>
  withProps(new Error("Service Unavailable"), {
    isAxiosError: true,
    response: { status: 503, headers: {} },
  });

function gatedClient(buildId: string, ceilings: DirectSpendCeilings = ROOMY) {
  return new DataForSeoClient(
    () => Promise.resolve(),
    dataForSeoSpendGate({ clientId: "client-1", buildId, ceilings, dir, now: () => NOW }),
  );
}

describe("DataForSEO price table (official pricing, retrieved 2026-12-04)", () => {
  it("prices the endpoints SEO-Bot calls", () => {
    // Live organic: $0.002 per SERP of 10 results; depth 20 is two SERPs.
    expect(estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "crm", depth: 20 }])).toBe(0.004);
    expect(estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "crm" }])).toBe(0.002);
    expect(estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "crm", depth: 15 }])).toBe(0.004);
    expect(estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "site:example.com crm" }])).toBe(0.01);
    // Every documented operator, read after DataForSEO's decoding (+ is a space, %XX decoded).
    for (const keyword of [
      "cache:example.com",
      "definition:crm",
      "site%3Aexample.com crm",
      "crm+site%3Aexample.com",
      "(intitle:crm)",
      "ALLINURL:crm",
    ]) {
      expect(estimateDataForSeoCostUsd(ORGANIC, [{ keyword, depth: 20 }])).toBe(0.02);
    }
    expect(estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "crm website audit", depth: 20 }])).toBe(
      0.004,
    );
    expect(estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "crm %E0%A4%A" }])).toBeNull();
    expect(
      estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "crm", calculate_rectangles: true }]),
    ).toBe(0.004);
    // Maps: one SERP holds up to 100 results.
    const maps = "/serp/google/maps/live/advanced";
    expect(estimateDataForSeoCostUsd(maps, [{ keyword: "crm", depth: 20 }])).toBe(0.002);
    expect(estimateDataForSeoCostUsd(maps, [{ keyword: "crm", depth: 101 }])).toBe(0.004);
    // Instant Pages: $0.00015 per page; load_resources adds $0.0003.
    expect(
      estimateDataForSeoCostUsd("/on_page/instant_pages", [{ url: "https://a.example/" }]),
    ).toBe(0.00015);
    expect(
      estimateDataForSeoCostUsd("/on_page/instant_pages", [
        { url: "https://a.example/", load_resources: true },
      ]),
    ).toBe(0.00045);
    // Backlinks: $0.024 per task + $0.000036 per row. A summary is one row; a
    // backlink list is reserved at the request's row limit.
    expect(estimateDataForSeoCostUsd("/backlinks/summary/live", [{ target: "a.example" }])).toBe(
      0.024036,
    );
    expect(
      estimateDataForSeoCostUsd("/backlinks/backlinks/live", [{ target: "a.example", limit: 50 }]),
    ).toBe(0.0258);
  });

  it("returns null where the price cannot be bounded in advance", () => {
    expect(
      estimateDataForSeoCostUsd("/backlinks/backlinks/live", [{ target: "a.example" }]),
    ).toBeNull();
    expect(estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "crm", max_crawl_pages: 3 }])).toBeNull();
    expect(estimateDataForSeoCostUsd("/keywords_data/google/search_volume/live", [{}])).toBeNull();
  });

  it("cites its sources", () => {
    for (const price of Object.values(DATAFORSEO_PRICE_TABLE.endpoints)) {
      expect(price.source).toMatch(/^https:\/\/dataforseo\.com\/pricing\//);
    }
    expect(DATAFORSEO_PRICE_TABLE.retrieved).toBe("2026-12-04");
  });

  it("reserves each call at its table price and settles the provider-reported cost", async () => {
    post.mockResolvedValueOnce(serpResponse(0.0021));
    await gatedClient("build-price").getOrganicSerp({ keyword: "crm consulting" });
    const summary = buildSpendSummary({ dir, clientId: "client-1", buildId: "build-price" });
    expect(summary.by_provider.dataforseo).toEqual({
      calls: 1,
      reserved_usd: 0.004,
      actual_usd: 0.0021,
      settled_calls: 1,
    });
  });
});

describe("per-build ceiling: a hard stop before every dispatch, retries included", () => {
  it("refuses a DataForSEO retry that would pass the ceiling; the retry is never sent", async () => {
    setBuildCeiling({ dir, clientId: "client-1", buildId: "build-retry", usd: 0.004, now: NOW });
    post.mockRejectedValueOnce(transient()).mockResolvedValueOnce(serpResponse(0.004));
    await expect(
      gatedClient("build-retry").getOrganicSerp({ keyword: "crm consulting" }),
    ).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(post).toHaveBeenCalledTimes(1);
    const summary = buildSpendSummary({ dir, clientId: "client-1", buildId: "build-retry" });
    expect(summary).toMatchObject({ ceiling_usd: 0.004, reserved_usd: 0.004, calls: 1 });
  });

  it("refuses a DeepSeek transport retry that would pass the ceiling", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 10, completion_tokens: 12 },
          }),
          { status: 200 },
        ),
      );
    const llm = createDeepSeekBuildIntelligenceLlm({
      env: { DEEPSEEK_API_KEY: "test-key" },
      transport,
      ledgerDir: dir,
      ceilings: ROOMY,
      sleep: () => Promise.resolve(),
      now: () => NOW,
    });
    const call = () =>
      llm.executePolicyJson("CONTENT_VALIDATION", {
        clientId: "client-1",
        buildId: "build-llm",
        module: "test",
        purpose: "validate",
        systemPrompt: "json",
        userPrompt: "route",
        validate: (parsed) => parsed as { ok: boolean },
        schemaRepairAttempts: 0,
        expectedOutputTokens: 2_500,
      });
    // Measure one reservation (no ceiling yet, the 503 then the reply), then
    // set the ceiling to exactly one reservation above what is already spent.
    await call();
    const one = buildSpendSummary({ dir, clientId: "client-1", buildId: "build-llm" });
    expect(one.calls).toBe(2);
    const perCall = one.reserved_usd / 2;
    transport.mockClear();
    transport.mockResolvedValueOnce(new Response("busy", { status: 503 }));
    setBuildCeiling({
      dir,
      clientId: "client-1",
      buildId: "build-llm",
      usd: one.reserved_usd + perCall,
      now: NOW,
    });
    // The first dispatch fits; the retry after the 503 does not, and is never sent.
    await expect(call()).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(buildSpendSummary({ dir, clientId: "client-1", buildId: "build-llm" }).calls).toBe(3);
  });

  it("a build without a ceiling is bounded only by the configured caps", async () => {
    post.mockRejectedValueOnce(transient()).mockResolvedValueOnce(serpResponse(0.004));
    await gatedClient("build-open").getOrganicSerp({ keyword: "crm consulting" });
    expect(post).toHaveBeenCalledTimes(2);
  });
});

describe("a spend refusal stops the build", () => {
  it("the blueprint's donor evidence fetch does not skip past a refusal", async () => {
    const payload: CompetitiveLandscapeV1 = {
      schema: WEBSITE_INTELLIGENCE_SCHEMAS.competitiveLandscape,
      market: { niche: "crm", country: "United States", language: "English", device: "desktop" },
      query_portfolio: [{ query_id: "q1", query: "crm", intent: "commercial", weight: 1 }],
      observations: [
        {
          observation_id: "q1-o1",
          query_id: "q1",
          rank: 1,
          url: "https://alpha.example/crm",
          domain: "alpha.example",
          observed_at: "2026-12-04T00:00:00.000Z",
          source: "dataforseo",
        },
      ],
      domains: [
        {
          domain: "alpha.example",
          aggregate_visibility: 1,
          qualifying_query_ids: ["q1"],
          observation_ids: ["q1-o1"],
        },
      ],
      selected_donors: [
        { domain: "alpha.example", aggregate_visibility: 1, observation_ids: ["q1-o1"] },
      ],
      exclusions: [],
      evidence_complete: true,
      ranking_llm_calls: 0,
    };
    const landscape = sealIntelligenceArtifact({
      artifact_type: "competitive_landscape",
      client_id: "client-1",
      build_id: "build-stop",
      producer: { repo: "SEO-Bot", version: "2.1.0" },
      payload,
    });
    const llm = {
      strategizeJson: vi.fn(() => {
        throw new Error("no model call may follow a spend refusal");
      }),
    };
    await expect(
      createSEOContentBlueprint(
        {
          client_id: "client-1",
          build_id: "build-stop",
          competitive_landscape: landscape,
          routes: [{ route_id: "home", path: "/", purpose: "primary landing" }],
          business_facts: [],
        },
        {
          llm: llm as never,
          dataForSeo: {
            async getPageContent() {
              throw new BudgetExhaustedError("Budget exhausted: build ceiling; not dispatched");
            },
          },
        },
      ),
    ).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(llm.strategizeJson).not.toHaveBeenCalled();
  });
});

describe("DataForSEO spend is reconciled to the provider-reported cost", () => {
  it("a settled call counts at its reported cost toward the build ceiling", async () => {
    setBuildCeiling({ dir, clientId: "client-1", buildId: "build-recon", usd: 0.006, now: NOW });
    post.mockResolvedValue(serpResponse(0.002));
    const client = gatedClient("build-recon");
    await client.getOrganicSerp({ keyword: "crm consulting" });
    // Reserved 0.004, reported 0.002: the second 0.004 reservation fits only because of it.
    await client.getOrganicSerp({ keyword: "revops consulting" });
    expect(post).toHaveBeenCalledTimes(2);
    await expect(client.getOrganicSerp({ keyword: "crm audit" })).rejects.toBeInstanceOf(
      BudgetExhaustedError,
    );
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("an unsettled call keeps counting at its reservation", async () => {
    setBuildCeiling({
      dir,
      clientId: "client-1",
      buildId: "build-unsettled",
      usd: 0.006,
      now: NOW,
    });
    post.mockResolvedValue(serpResponse());
    const client = gatedClient("build-unsettled");
    await client.getOrganicSerp({ keyword: "crm consulting" });
    await expect(client.getOrganicSerp({ keyword: "revops consulting" })).rejects.toBeInstanceOf(
      BudgetExhaustedError,
    );
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("reconciled cost also counts toward DAILY_SPEND_CAP", async () => {
    post.mockResolvedValue(serpResponse(0.001));
    const client = gatedClient("build-daily", { ...ROOMY, dailyUsd: 0.005 });
    await client.getOrganicSerp({ keyword: "crm consulting" });
    await client.getOrganicSerp({ keyword: "revops consulting" });
    expect(post).toHaveBeenCalledTimes(2);
    expect(
      buildSpendSummary({ dir, clientId: "client-1", buildId: "build-daily" }).actual_usd,
    ).toBe(0.002);
  });
});

describe("a reservation is an upper bound, and an overshoot stops the build and is reported", () => {
  it("prices n search operators at 5^n base, add-ons included", () => {
    expect(estimateDataForSeoCostUsd(ORGANIC, [{ keyword: "site:a.example intitle:crm" }])).toBe(
      0.05,
    );
    expect(
      estimateDataForSeoCostUsd(ORGANIC, [
        { keyword: "site:a.example intitle:crm inurl:pricing", depth: 20 },
      ]),
    ).toBe(0.5);
    expect(
      estimateDataForSeoCostUsd(ORGANIC, [
        { keyword: "site:a.example crm", calculate_rectangles: true },
      ]),
    ).toBe(0.02);
  });

  it("a provider-reported cost above the reservation counts, exhausts the ceiling and refuses the next dispatch", async () => {
    setBuildCeiling({ dir, clientId: "client-1", buildId: "build-over", usd: 0.01, now: NOW });
    // Reserved 0.004 (depth 20); the provider reports 0.012, past the 0.01 ceiling.
    post.mockResolvedValue(serpResponse(0.012));
    const client = gatedClient("build-over");
    await client.getOrganicSerp({ keyword: "crm consulting" });
    await expect(client.getOrganicSerp({ keyword: "revops" })).rejects.toBeInstanceOf(
      BudgetExhaustedError,
    );
    expect(post).toHaveBeenCalledTimes(1);
    const summary = buildSpendSummary({ dir, clientId: "client-1", buildId: "build-over" });
    expect(summary.counted_usd).toBe(0.012);
    expect(summary.exhausted).toBe(true);
    expect(summary.overshoots).toEqual([
      expect.objectContaining({
        kind: "call_above_reservation",
        provider: "dataforseo",
        reserved_usd: 0.004,
        actual_usd: 0.012,
        basis: "provider_reported",
      }),
      { kind: "build_above_ceiling", ceiling_usd: 0.01, counted_usd: 0.012 },
    ]);
  });

  it("counted spend that reaches the ceiling exactly refuses even a free reservation", () => {
    setBuildCeiling({ dir, clientId: "client-1", buildId: "build-full", usd: 0.004, now: NOW });
    const first = reserveDirectSpendEntry({
      dir,
      clientId: "client-1",
      buildId: "build-full",
      usd: 0.004,
      ceilings: ROOMY,
      now: NOW,
    });
    expect("entryId" in first).toBe(true);
    const next = reserveDirectSpendEntry({
      dir,
      clientId: "client-1",
      buildId: "build-full",
      usd: 0,
      ceilings: ROOMY,
      now: NOW,
    });
    expect(next).toEqual({ refused: "build" });
    const summary = buildSpendSummary({ dir, clientId: "client-1", buildId: "build-full" });
    expect(summary.exhausted).toBe(true);
    expect(summary.overshoots).toEqual([]);
  });

  it("a usage-priced cost counts only when it exceeds the reservation", () => {
    setBuildCeiling({ dir, clientId: "client-1", buildId: "build-usage", usd: 1, now: NOW });
    const reserve = (usd: number) => {
      const result = reserveDirectSpendEntry({
        dir,
        clientId: "client-1",
        buildId: "build-usage",
        usd,
        ceilings: ROOMY,
        now: NOW,
        provider: "deepseek",
      });
      if (!("entryId" in result)) throw new Error("refused");
      return result.entryId;
    };
    const under = reserve(0.3);
    settleDirectSpend({ dir, entryId: under, usd: 0.1, basis: "usage_priced", now: NOW });
    const over = reserve(0.3);
    settleDirectSpend({ dir, entryId: over, usd: 0.5, basis: "usage_priced", now: NOW });
    const summary = buildSpendSummary({ dir, clientId: "client-1", buildId: "build-usage" });
    expect(summary.counted_usd).toBe(0.8);
    expect(summary.overshoots).toEqual([
      expect.objectContaining({ kind: "call_above_reservation", entry_id: over, actual_usd: 0.5 }),
    ]);
    expect(
      reserveDirectSpendEntry({
        dir,
        clientId: "client-1",
        buildId: "build-usage",
        usd: 0.25,
        ceilings: ROOMY,
        now: NOW,
      }),
    ).toEqual({ refused: "build" });
  });
});

describe("unknown prices fail closed under a ceiling", () => {
  it("refuses an unpriced DataForSEO call before it is sent", async () => {
    setBuildCeiling({ dir, clientId: "client-1", buildId: "build-unpriced", usd: 5, now: NOW });
    await expect(
      gatedClient("build-unpriced").getOrganicSerp({ keyword: "crm %E0%A4%A" }),
    ).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(post).not.toHaveBeenCalled();
  });

  it("admits it without a ceiling, and counts it as unpriced", async () => {
    const gate = dataForSeoSpendGate({
      clientId: "client-1",
      buildId: "build-unceiled",
      ceilings: ROOMY,
      dir,
      now: () => NOW,
    });
    await gate.reserve("/backlinks/summary/live", null);
    expect(
      buildSpendSummary({ dir, clientId: "client-1", buildId: "build-unceiled" }).unpriced_calls,
    ).toBe(1);
  });
});

describe("DAILY_SPEND_CAP and the period caps still apply", () => {
  it("refuses on the daily cap even under a generous build ceiling", () => {
    const ceilings = { ...ROOMY, dailyUsd: 0.005 };
    setBuildCeiling({ dir, clientId: "client-1", buildId: "build-day", usd: 10, now: NOW });
    const reserve = (usd: number) =>
      reserveDirectSpendEntry({
        dir,
        clientId: "client-1",
        buildId: "build-day",
        usd,
        ceilings,
        now: NOW,
        provider: "dataforseo",
      });
    expect("entryId" in reserve(0.004)).toBe(true);
    expect(reserve(0.004)).toEqual({ refused: "day" });
  });

  it("counts another build of the same client toward the daily cap", () => {
    const ceilings = { ...ROOMY, dailyUsd: 0.006 };
    const reserve = (buildId: string) =>
      reserveDirectSpendEntry({
        dir,
        clientId: "client-1",
        buildId,
        usd: 0.004,
        ceilings,
        now: NOW,
      });
    expect("entryId" in reserve("build-a")).toBe(true);
    expect(reserve("build-b")).toEqual({ refused: "day" });
  });
});

describe("admission and the per-build summary returned to Website-Bot", () => {
  async function app() {
    const server = Fastify({ logger: false });
    registerBuildSpendReporting(server, { dir, now: () => NOW });
    server.post("/api/build-intelligence/competitive-landscape", async (request, reply) => {
      const body = request.body as { client_id: string; build_id: string };
      const refused = admitBuildCeiling(request, reply, body.client_id, body.build_id, {
        dir,
        now: () => NOW,
      });
      if (refused) return refused;
      const gate = dataForSeoSpendGate({
        clientId: body.client_id,
        buildId: body.build_id,
        ceilings: ROOMY,
        dir,
        now: () => NOW,
      });
      gate.settle(await gate.reserve(ORGANIC, 0.004), 0.002);
      return reply.status(201).send({ ok: true });
    });
    await server.ready();
    return server;
  }

  it("records the ceiling and returns the build's summary on the response and the GET path", async () => {
    const server = await app();
    const res = await server.inject({
      method: "POST",
      url: "/api/build-intelligence/competitive-landscape",
      headers: { [BUILD_CEILING_HEADER]: "1.50" },
      payload: { client_id: "client-1", build_id: "build-summary" },
    });
    expect(res.statusCode).toBe(201);
    const summary = JSON.parse(String(res.headers[BUILD_SPEND_HEADER]));
    expect(summary).toMatchObject({
      schema: "l9.build-spend-summary/v1",
      client_id: "client-1",
      build_id: "build-summary",
      ceiling_usd: 1.5,
      reserved_usd: 0.004,
      actual_usd: 0.002,
      calls: 1,
      unpriced_calls: 0,
      price_table: DATAFORSEO_PRICE_TABLE.version,
    });
    const read = await server.inject({
      method: "GET",
      url: `${BUILD_SPEND_PATH}?client_id=client-1&build_id=build-summary`,
    });
    expect(read.json()).toEqual(summary);
    await server.close();
  });

  it("refuses a malformed ceiling and records nothing", async () => {
    const server = await app();
    for (const value of ["-1", "0", "0.00001", "abc", "1e3", ".5"]) {
      const res = await server.inject({
        method: "POST",
        url: "/api/build-intelligence/competitive-landscape",
        headers: { [BUILD_CEILING_HEADER]: value },
        payload: { client_id: "client-1", build_id: "build-bad" },
      });
      expect(res.statusCode).toBe(400);
    }
    expect(buildSpendSummary({ dir, clientId: "client-1", buildId: "build-bad" })).toMatchObject({
      ceiling_usd: null,
      calls: 0,
    });
    await server.close();
  });

  it("parses the header strictly: a decimal above 0 with at most 4 decimal places", () => {
    expect(parseBuildCeiling(undefined)).toEqual({ usd: undefined });
    expect(parseBuildCeiling("0.75")).toEqual({ usd: 0.75 });
    expect(parseBuildCeiling("0.0001")).toEqual({ usd: 0.0001 });
    expect(parseBuildCeiling("25000")).toEqual({ usd: 25000 });
    for (const bad of ["0", "0.0000", "1.12345", "-0.5", "1,5", " ", "Infinity"]) {
      expect(parseBuildCeiling(bad)).toHaveProperty("error");
    }
    expect(parseBuildCeiling(["1", "2"])).toHaveProperty("error");
  });
});
