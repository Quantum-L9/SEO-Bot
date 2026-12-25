/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Per-client activation of the four discoverability capabilities, and
 * change-only search submission with durable receipts. HTTP is the recorded
 * fixture double, DNS is stubbed to a public address, and every provider
 * client is a double: nothing leaves the process.
 */

import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  contractPath,
  fakeFetch,
  goodSite,
  ORIGIN,
  page,
  publicLookup,
  type RecordedRequest,
  type SiteMap,
  siteSpec,
} from "./fake-site.js";

const hoisted = vi.hoisted(() => ({
  info: vi.fn(),
  sendAlert: vi.fn(async (_alert: unknown) => undefined),
  getRankings: vi.fn(async () => ({
    position: 1,
    url: "https://www.site.example/",
    serpFeatures: [],
    competitors: [],
  })),
  observe: vi.fn(async () => ({ content: "", citations: [] as string[] })),
  requests: [] as Array<{ url: string; init: RequestInit | undefined }>,
}));

vi.mock("../../../src/core/config.js", () => ({
  getConfig: () => ({
    DISCOVERABILITY_CONTRACT_SOURCE: contractPath,
    DISCOVERABILITY_MAX_KEYWORDS: 5,
    SEARCH_SUBMISSION_DRY_RUN: true,
    SEARCH_SUBMISSION_MAX_URLS: 100,
  }),
}));
vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: hoisted.info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert: hoisted.sendAlert }),
}));
vi.mock("../../../src/services/dataforseo.js", () => ({
  DataForSeoClient: class {
    getRankings = hoisted.getRankings;
  },
}));
vi.mock("../../../src/modules/aeo-geo/answer-engine-port.js", () => ({
  getAnswerEnginePort: () => ({
    engine: "perplexity",
    isConfigured: () => true,
    observe: hoisted.observe,
  }),
}));
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34" }] }));
// Transport surveillance (F-012) runs in the same job; its own suite drives it
// against local TLS servers. Here it is a double, so no socket is ever opened.
const transport = vi.hoisted(() => ({
  verifyTransport: vi.fn(async (_spec: unknown, _deps: unknown) => ({
    origin: "https://www.site.example",
    checkedAt: "2026-12-04T00:00:00.000Z",
    certificates: [],
    hsts: null,
    findings: [],
    status: "pass" as const,
    severity: null,
  })),
}));
// The real module's ids and constants (the contract loader maps them); only the run is stubbed.
vi.mock("../../../src/modules/web-vitals/transport-checks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/modules/web-vitals/transport-checks.js")>()),
  verifyTransport: transport.verifyTransport,
}));
vi.mock("../../../src/modules/web-vitals/transport-state-store.js", () => ({
  JobExecutionTransportStateStore: class {},
}));

const links = vi.hoisted(() => ({ recordLinkGraph: vi.fn(async () => null) }));
vi.mock("../../../src/modules/web-vitals/link-graph-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/modules/web-vitals/link-graph-store.js")>()),
  recordLinkGraph: links.recordLinkGraph,
}));

import { registerDiscoverabilityAeoHandlers } from "../../../src/modules/aeo-geo/discoverability-citations.js";
import {
  registerDiscoverabilitySerpHandlers,
  submitVerifiedSite,
} from "../../../src/modules/serp-intelligence/discoverability-monitor.js";
import {
  capabilityGate,
  registerDiscoverabilityHandlers,
} from "../../../src/modules/web-vitals/discoverability-job.js";
import {
  BingWebmasterAdapter,
  type SearchSubmissionAdapter,
} from "../../../src/services/search-submission.js";
import { InMemorySubmissionReceiptStore } from "../../../src/services/submission-ledger.js";

type Handler = (job: Job) => Promise<void>;
const handlers = new Map<string, Handler>();
const scheduler = {
  registerHandler: (name: string, handler: Handler) => handlers.set(name, handler),
};
registerDiscoverabilityHandlers(scheduler);
registerDiscoverabilitySerpHandlers(scheduler);
registerDiscoverabilityAeoHandlers(scheduler);

function clientConfigWith(capabilities: Record<string, unknown> | undefined) {
  return {
    targetKeywords: [{ keyword: "crm consulting" }],
    discoverability: { ...siteSpec(), ...(capabilities === undefined ? {} : { capabilities }) },
  };
}

function job(clientId: string, clientConfig: unknown): Job {
  return { data: { clientId, clientDomain: "site.example", clientConfig } } as unknown as Job;
}

function useSite(site: SiteMap) {
  hoisted.requests.length = 0;
  vi.stubGlobal("fetch", fakeFetch(site, hoisted.requests as RecordedRequest[]));
}

beforeEach(() => {
  hoisted.info.mockClear();
  hoisted.sendAlert.mockClear();
  hoisted.getRankings.mockClear();
  hoisted.observe.mockClear();
  useSite(goodSite());
});

describe("per-client activation (clientConfig.discoverability.capabilities)", () => {
  it("is off unless the capability is exactly true", () => {
    const log = { info: vi.fn() };
    expect(
      capabilityGate(
        { clientId: "a", clientConfig: clientConfigWith({ verify: true }) },
        "verify",
        log,
      ),
    ).toBe(true);
    for (const capabilities of [
      undefined,
      {},
      { verify: "true" },
      { verify: 1 },
      { submit: true },
    ]) {
      expect(
        capabilityGate(
          { clientId: "a", clientConfig: clientConfigWith(capabilities) },
          "verify",
          log,
        ),
      ).toBe(false);
    }
    expect(capabilityGate({ clientId: "a", clientConfig: {} }, "verify", log)).toBe(false);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: "a",
        capability: "verify",
        outcome: "skipped",
        reason: "capability_disabled",
      }),
      expect.any(String),
    );
  });

  const cases: Array<[string, string, () => number]> = [
    ["vitals:verify-discoverability", "verify", () => hoisted.requests.length],
    [
      "serp:discoverability-rank-monitor",
      "rank_monitor",
      () => hoisted.getRankings.mock.calls.length,
    ],
    [
      "aeo:discoverability-citation-monitor",
      "citation_monitor",
      () => hoisted.observe.mock.calls.length,
    ],
  ];

  for (const [jobName, capability, activity] of cases) {
    it(`${jobName} runs for an enabled client and skips (recorded) a disabled or unset one`, async () => {
      const handler = handlers.get(jobName);
      if (!handler) throw new Error(`${jobName} not registered`);
      await handler(job("off", clientConfigWith({ [capability]: false })));
      await handler(job("unset", clientConfigWith(undefined)));
      expect(activity()).toBe(0);
      const skips = hoisted.info.mock.calls.filter(
        ([obj]) => (obj as { reason?: string }).reason === "capability_disabled",
      );
      expect(skips.map(([obj]) => (obj as { clientId: string }).clientId)).toEqual([
        "off",
        "unset",
      ]);
      await handler(job("on", clientConfigWith({ [capability]: true })));
      expect(activity()).toBeGreaterThan(0);
    });
  }

  it("one client's flag does not affect another", async () => {
    const handler = handlers.get("vitals:verify-discoverability");
    if (!handler) throw new Error("verifier not registered");
    await handler(job("enabled", clientConfigWith({ verify: true })));
    const afterEnabled = hoisted.requests.length;
    expect(afterEnabled).toBeGreaterThan(0);
    await handler(job("disabled", clientConfigWith({ rank_monitor: true })));
    expect(hoisted.requests.length).toBe(afterEnabled);
  });

  it("transport surveillance runs in the verifier job only for an enabled client", async () => {
    const handler = handlers.get("vitals:verify-discoverability");
    if (!handler) throw new Error("verifier not registered");
    transport.verifyTransport.mockClear();
    await handler(job("off", clientConfigWith({ verify: false })));
    await handler(job("unset", clientConfigWith(undefined)));
    expect(transport.verifyTransport).not.toHaveBeenCalled();
    await handler(job("on", clientConfigWith({ verify: true })));
    expect(transport.verifyTransport).toHaveBeenCalledTimes(1);
    expect(transport.verifyTransport.mock.calls[0]?.[1]).toMatchObject({ clientId: "on" });
  });

  it("the verifier job keeps the link graph it read", async () => {
    links.recordLinkGraph.mockClear();
    await handlers.get("vitals:verify-discoverability")?.(
      job("on", clientConfigWith({ verify: true })),
    );
    expect(links.recordLinkGraph.mock.calls).toEqual([
      [
        expect.anything(),
        "on",
        expect.objectContaining({ complete: true, orphans: [] }),
        expect.any(String),
      ],
    ]);
  });
});

describe("change-only submission with durable receipts", () => {
  const enabled = () => job("client-1", clientConfigWith({ submit: true }));

  function fakeAdapter(): SearchSubmissionAdapter & { submit: ReturnType<typeof vi.fn> } {
    return {
      mechanism: "indexnow",
      missingConfiguration: () => [],
      submit: vi.fn(async () => ({
        mechanism: "indexnow" as const,
        status: "submitted" as const,
        responses: [200],
      })),
    };
  }

  function deps(
    store: InMemorySubmissionReceiptStore,
    adapters: SearchSubmissionAdapter[],
    site: SiteMap,
  ) {
    return {
      store,
      adapters,
      verifier: { lookup: publicLookup, fetchImpl: fakeFetch(site) },
      now: () => new Date("2026-12-04T12:00:00Z"),
    };
  }

  it("submits new URLs, then does not resubmit unchanged ones", async () => {
    const store = new InMemorySubmissionReceiptStore();
    const adapter = fakeAdapter();
    const first = await submitVerifiedSite(enabled(), deps(store, [adapter], goodSite()));
    expect(first?.map((r) => [r.outcome, r.urls.map((u) => u.url)])).toEqual([
      ["submitted", [`${ORIGIN}/`, `${ORIGIN}/about/`]],
    ]);
    const second = await submitVerifiedSite(enabled(), deps(store, [adapter], goodSite()));
    expect(second?.map((r) => [r.outcome, r.urls])).toEqual([["skipped_unchanged", []]]);
    expect(adapter.submit).toHaveBeenCalledTimes(1);
    expect(store.receipts).toHaveLength(2);
  });

  it("resubmits only the URL whose content changed", async () => {
    const store = new InMemorySubmissionReceiptStore();
    const adapter = fakeAdapter();
    await submitVerifiedSite(enabled(), deps(store, [adapter], goodSite()));
    const changed = goodSite();
    changed[`${ORIGIN}/about/`] = {
      body: page("/about/", { title: "Site Example /about/ (updated)" }),
    };
    const receipts = await submitVerifiedSite(enabled(), deps(store, [adapter], changed));
    expect(receipts?.[0]?.urls.map((u) => u.url)).toEqual([`${ORIGIN}/about/`]);
    expect(adapter.submit.mock.calls[1]?.[0]).toMatchObject({ urls: [`${ORIGIN}/about/`] });
  });

  it("writes to a Search Console property only when it is the client's own", async () => {
    const submitWith = async (property: string | undefined) => {
      const google = {
        ...fakeAdapter(),
        mechanism: "google_search_console_sitemaps" as const,
      };
      const other = fakeAdapter();
      const config = clientConfigWith({ submit: true });
      const target = job("client-1", {
        ...config,
        discoverability: {
          ...config.discoverability,
          ...(property ? { search_console_property: property } : {}),
        },
      });
      await submitVerifiedSite(target, {
        ...deps(new InMemorySubmissionReceiptStore(), [google, other], goodSite()),
        ownedByAnother: async () => false,
      });
      expect(other.submit).toHaveBeenCalledTimes(1);
      return google.submit.mock.calls.map(([request]) => request.searchConsoleProperty);
    };
    expect(await submitWith(undefined)).toEqual([`${ORIGIN}/`]);
    expect(await submitWith("sc-domain:site.example")).toEqual(["sc-domain:site.example"]);
    expect(await submitWith("sc-domain:rival.example")).toEqual([]);
    expect(await submitWith("sc-domain:notsite.example")).toEqual([]);
  });

  it("a failed verification blocks submission and writes no receipt", async () => {
    const store = new InMemorySubmissionReceiptStore();
    const adapter = fakeAdapter();
    const broken = goodSite();
    delete broken[`${ORIGIN}/robots.txt`];
    expect(await submitVerifiedSite(enabled(), deps(store, [adapter], broken))).toBeNull();
    expect(adapter.submit).not.toHaveBeenCalled();
    expect(store.receipts).toHaveLength(0);
    expect(hoisted.sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ severity: "critical" }),
    );
  });

  it("writes a receipt in dry-run, and a dry run never counts as a past submission", async () => {
    const store = new InMemorySubmissionReceiptStore();
    const bing = new BingWebmasterAdapter({
      SEARCH_SUBMISSION_DRY_RUN: true,
      SEARCH_SUBMISSION_MAX_URLS: 100,
      BING_WEBMASTER_API_KEY: "fixture-bing-key",
    });
    await submitVerifiedSite(enabled(), deps(store, [bing], goodSite()));
    await submitVerifiedSite(enabled(), deps(store, [bing], goodSite()));
    expect(store.receipts.map((r) => [r.engine, r.outcome, r.dryRun, r.urls.length])).toEqual([
      ["bing_webmaster", "dry_run", true, 2],
      ["bing_webmaster", "dry_run", true, 2],
    ]);
    expect(store.receipts[0]).toMatchObject({
      clientId: "client-1",
      responseStatus: null,
      verification: { contractVersion: "1.1.0", reportStatus: "pass" },
      createdAt: "2026-12-04T12:00:00.000Z",
    });
  });

  it("refuses to submit without a durable receipt store, and when the capability is off", async () => {
    const adapter = fakeAdapter();
    expect(
      await submitVerifiedSite(enabled(), {
        ...deps(new InMemorySubmissionReceiptStore(), [adapter], goodSite()),
        store: null,
      }),
    ).toBeNull();
    const off = job("client-2", clientConfigWith({ verify: true }));
    expect(
      await submitVerifiedSite(
        off,
        deps(new InMemorySubmissionReceiptStore(), [adapter], goodSite()),
      ),
    ).toBeNull();
    expect(adapter.submit).not.toHaveBeenCalled();
  });
});
