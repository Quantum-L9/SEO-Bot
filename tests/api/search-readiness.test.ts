/* L9_META
 * layer: test
 * role: api_unit_test
 * status: active
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  client: undefined as { config: unknown; active?: boolean } | undefined,
}));
vi.mock("../../src/core/database/index.js", () => {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => (state.client ? [state.client] : []),
  };
  return { getDb: () => ({ select: () => chain }), schema: { clients: {} } };
});
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    SEARCH_SUBMISSION_DRY_RUN: true,
    SEARCH_SUBMISSION_MAX_URLS: 100,
    BING_WEBMASTER_API_KEY: "bing-key-value",
  }),
}));

import { registerSearchReadinessRoute } from "../../src/api/search-readiness.js";
import type { LiveLinkGraph } from "../../src/modules/web-vitals/internal-link-graph.js";
import { searchReadiness } from "../../src/services/search-readiness.js";
import { InMemorySubmissionReceiptStore } from "../../src/services/submission-ledger.js";

const CLIENT = "33333333-3333-4333-8333-333333333333";
const LIVE = {
  SEARCH_SUBMISSION_DRY_RUN: false,
  SEARCH_SUBMISSION_MAX_URLS: 100,
  INDEXNOW_ENDPOINT: "https://api.indexnow.example/indexnow",
  INDEXNOW_KEY: "0123456789abcdef",
};

async function submittedStore(outcome: "submitted" | "failed", dryRun: boolean) {
  const store = new InMemorySubmissionReceiptStore();
  await store.append({
    clientId: CLIENT,
    engine: "indexnow",
    outcome,
    dryRun,
    urls: [{ url: "https://site.example/", signature: "a" }],
    responseStatus: 200,
    error: null,
    verification: { contractVersion: "1.3.0", checkedAt: "2026-12-24", reportStatus: "pass" },
    createdAt: "2026-12-24T00:00:00.000Z",
  });
  return store;
}

describe("searchReadiness", () => {
  it("never lets one state stand for the next", async () => {
    const input = {
      clientId: CLIENT,
      clientActive: true,
      config: LIVE,
      jobEnabled: true,
      checkContract: true,
      submitCapability: true,
    };
    const [ready] = await searchReadiness({
      ...input,
      receipts: await submittedStore("submitted", false),
    });
    expect(ready).toEqual({
      mechanism: "indexnow",
      implemented: true,
      configured: { state: true, missing: [] },
      activated: { state: true, blocked_by: [] },
      submitted: { state: true, urls: 1 },
      // An accepted submission is not an indexed page.
      independently_verified: { state: "unknown", reason: expect.any(String) },
    });

    // Configured and enabled, with only a dry run or a refusal on record: nothing was submitted.
    for (const [outcome, dryRun] of [
      ["submitted", true],
      ["failed", false],
    ] as const) {
      const [entry] = await searchReadiness({
        ...input,
        receipts: await submittedStore(outcome, dryRun),
      });
      expect(entry?.submitted).toEqual({ state: false, urls: 0 });
    }
    const [blind] = await searchReadiness({ ...input, receipts: null });
    expect(blind?.submitted).toEqual({ state: "unknown", urls: null });
    // The job sends nothing without a place to keep its receipts.
    expect(blind?.activated).toEqual({ state: false, blocked_by: ["no_receipt_store"] });
    const [unreadable] = await searchReadiness({
      ...input,
      receipts: { lastSubmittedSignatures: vi.fn().mockRejectedValue(new Error("down")) },
    });
    expect(unreadable?.submitted).toEqual({ state: "unknown", urls: null });
  });

  it("names everything that keeps a mechanism from sending", async () => {
    const entries = await searchReadiness({
      clientId: CLIENT,
      clientActive: false,
      checkContract: false,
      config: { ...LIVE, SEARCH_SUBMISSION_DRY_RUN: true },
      jobEnabled: false,
      submitCapability: false,
      receipts: new InMemorySubmissionReceiptStore(),
    });
    const blocks = Object.fromEntries(
      entries.map((entry) => [entry.mechanism, entry.activated.blocked_by]),
    );
    const rest = [
      "client_inactive",
      "job_disabled",
      "client_capability_off",
      "no_check_contract",
      "dry_run",
    ];
    expect(blocks).toEqual({
      indexnow: rest,
      bing_webmaster: ["not_configured", ...rest],
      google_search_console_sitemaps: ["not_configured", ...rest],
    });
  });
});

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  state.client = undefined;
});

async function get(clientId: string, graph: LiveLinkGraph | null = null) {
  app = Fastify();
  await registerSearchReadinessRoute(app, {
    receipts: new InMemorySubmissionReceiptStore(),
    links: { last: async () => graph && { checkedAt: "2026-12-24T00:30:00.000Z", graph } },
  });
  return app.inject({ method: "GET", url: `/api/clients/${clientId}/search-readiness` });
}

describe("GET /api/clients/:clientId/search-readiness", () => {
  it("reports the job as it is shipped: disabled, dry run, and no setting's value", async () => {
    state.client = {
      active: true,
      config: { discoverability: { capabilities: { verify: true } } },
    };
    const response = await get(CLIENT);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ live_checks_enabled: true, internal_links: null });
    const bing = body.mechanisms.find(
      (entry: { mechanism: string }) => entry.mechanism === "bing_webmaster",
    );
    expect(bing.configured).toEqual({ state: true, missing: [] });
    expect(bing.activated.blocked_by).toEqual([
      "job_disabled",
      "client_capability_off",
      "no_check_contract",
      "dry_run",
    ]);
    expect(response.body).not.toContain("bing-key-value");
  });

  it("shows the last live link graph", async () => {
    state.client = { config: {} };
    const graph: LiveLinkGraph = {
      complete: true,
      unread_pages: [],
      pages: [],
      orphans: ["/contact/"],
      unreachable: ["/contact/"],
      too_deep: [],
      indirect_links: [],
      unchecked_links: [],
      repairs: [
        {
          page: "/",
          edits: [{ fault: "no_content_link", to: "/contact/" }],
        },
      ],
      unplaced: [],
    };
    const body = (await get(CLIENT, graph)).json();
    expect(body.internal_links).toMatchObject({
      checked_at: "2026-12-24T00:30:00.000Z",
      no_content_link: ["/contact/"],
      repairs: graph.repairs,
    });
  });

  it("refuses an id that is not a UUID and an unknown client", async () => {
    expect((await get("nope")).statusCode).toBe(400);
    await app?.close();
    expect((await get(CLIENT)).statusCode).toBe(404);
  });
});
