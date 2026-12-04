/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Fail-closed contract loading, the QAP canonical-origin fixture, client
 * declarations, and the notification path for verifier outcomes.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sendAlert = vi.hoisted(() => vi.fn(async (_alert: unknown) => undefined));
vi.mock("../../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert }),
}));
vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/config.js", () => ({ getConfig: () => ({}) }));

import {
  DiscoverabilityContractUnavailableError,
  loadDiscoverabilityContract,
} from "../../../src/modules/web-vitals/discoverability-contract.js";
import {
  CONTRACT_UNAVAILABLE_RULE_ID,
  notifyVerificationOutcome,
  runDiscoverabilityVerification,
  siteDeclarationFromClient,
} from "../../../src/modules/web-vitals/discoverability-job.js";
import {
  contractPath,
  fakeFetch,
  goodSite,
  page,
  SITE,
  type SiteMap,
  sitemap,
} from "./fake-site.js";

const contractJson = readFileSync(contractPath, "utf8");
const CONTRACT_URL =
  "https://raw.githubusercontent.com/Quantum-L9/Website-Bot/abc123/contracts/discoverability_contract.json";

beforeEach(() => sendAlert.mockClear());

describe("discoverability contract loader — fails closed", () => {
  it("loads and validates the contract from a pinned https source", async () => {
    const contract = await loadDiscoverabilityContract(CONTRACT_URL, {
      fetchImpl: fakeFetch({ [CONTRACT_URL]: { body: contractJson } }),
    });
    expect(contract.rules).toHaveLength(9);
  });

  it("loads from an absolute file path", async () => {
    const contract = await loadDiscoverabilityContract(contractPath);
    expect(contract.contract).toBe("discoverability_contract");
  });

  const failures: Array<[string, string | undefined, SiteMap]> = [
    ["unconfigured", undefined, {}],
    ["unreachable (404)", CONTRACT_URL, {}],
    ["not JSON", CONTRACT_URL, { [CONTRACT_URL]: { body: "rules: [" } }],
    ["schema-invalid", CONTRACT_URL, { [CONTRACT_URL]: { body: '{"contract":"x"}' } }],
    [
      "missing an obligation (coverage unknown)",
      CONTRACT_URL,
      {
        [CONTRACT_URL]: {
          body: JSON.stringify({
            ...JSON.parse(contractJson),
            rules: JSON.parse(contractJson).rules.filter(
              (r: { obligation: string }) => r.obligation !== "json_ld",
            ),
          }),
        },
      },
    ],
    ["plain-http source", "http://example.com/contract.json", {}],
  ];

  for (const [name, source, site] of failures) {
    it(`rejects a contract that is ${name}`, async () => {
      await expect(
        loadDiscoverabilityContract(source, { fetchImpl: fakeFetch(site) }),
      ).rejects.toBeInstanceOf(DiscoverabilityContractUnavailableError);
    });
  }

  it("never runs the checks when the contract is unavailable, and alerts critically", async () => {
    const requests: Array<{ url: string }> = [];
    const outcome = await runDiscoverabilityVerification(SITE, undefined, {
      fetchImpl: fakeFetch(goodSite(), requests as never),
    });
    expect(outcome.status).toBe("contract_unavailable");
    expect(requests).toHaveLength(0);
    await notifyVerificationOutcome("site.example", outcome);
    expect(sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "critical",
        data: expect.objectContaining({ ruleId: CONTRACT_UNAVAILABLE_RULE_ID }),
      }),
    );
  });
});

describe("QAP fixture — canonical origin serving a different site", () => {
  const qap = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../fixtures/discoverability/qap-concept-d-20261204.json", import.meta.url),
      ),
      "utf8",
    ),
  ) as {
    servedOrigin: string;
    canonicalOrigin: string;
    routes: string[];
    robotsTxt: string;
    previousSiteHtml: string;
  };

  function qapSite(): SiteMap {
    const site: SiteMap = {
      [`${qap.servedOrigin}/robots.txt`]: { body: qap.robotsTxt },
      [`${qap.canonicalOrigin}/sitemap.xml`]: { body: sitemap(qap.routes, qap.canonicalOrigin) },
    };
    for (const route of qap.routes) {
      const canonical = `${qap.canonicalOrigin}${route}`;
      site[`${qap.servedOrigin}${route}`] = {
        body: page(route, { title: `Quantum AI Partners ${route}`, canonical: [canonical] }),
      };
      site[canonical] = { body: qap.previousSiteHtml };
    }
    return site;
  }

  it("rejects the served origin: canonicals and sitemap point at a host serving other content", async () => {
    const outcome = await runDiscoverabilityVerification(
      {
        productionOrigin: qap.servedOrigin,
        publicPaths: qap.routes,
        privatePaths: [],
        noindexPaths: [],
      },
      contractPath,
      { fetchImpl: fakeFetch(qapSite()) },
    );
    if (outcome.status !== "verified") throw new Error("contract should load");
    const checks = new Set(outcome.report.findings.map((f) => f.check));
    expect(checks).toContain("cross_origin");
    expect(checks).toContain("different_content");
    expect(checks).toContain("sitemap_wrong_domain");
    expect(outcome.report.findings.filter((f) => f.check === "different_content")).toHaveLength(
      qap.routes.length,
    );
    expect(outcome.report.status).toBe("fail");
    await notifyVerificationOutcome("quantumaipartners.com", outcome);
    expect(sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ severity: "critical", module: "web-vitals" }),
    );
  });
});

describe("client declaration and notification", () => {
  it("defaults the production origin to https://<domain> and validates declared paths", () => {
    expect(siteDeclarationFromClient("site.example", { targetKeywords: [] })).toMatchObject({
      productionOrigin: "https://site.example",
      privatePaths: [],
    });
    expect(
      siteDeclarationFromClient("site.example", {
        discoverability: { productionOrigin: "https://www.site.example", privatePaths: ["/admin"] },
      }),
    ).toMatchObject({ productionOrigin: "https://www.site.example", privatePaths: ["/admin"] });
    expect(() =>
      siteDeclarationFromClient("site.example", { discoverability: { privatePaths: ["admin"] } }),
    ).toThrow();
  });

  it("stays silent on a clean pass", async () => {
    const outcome = await runDiscoverabilityVerification(SITE, contractPath, {
      fetchImpl: fakeFetch(goodSite()),
    });
    await notifyVerificationOutcome("site.example", outcome);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("alerts with rule id, URL and evidence for every violation", async () => {
    const site = goodSite();
    delete site["https://www.site.example/robots.txt"];
    const outcome = await runDiscoverabilityVerification(SITE, contractPath, {
      fetchImpl: fakeFetch(site),
    });
    await notifyVerificationOutcome("site.example", outcome);
    const alert = sendAlert.mock.calls[0]?.[0] as unknown as {
      message: string;
      data: { report: { findings: unknown[] } };
    };
    expect(alert.message).toContain(
      "[DISC-ROBOTS/blocking] missing https://www.site.example/robots.txt",
    );
    expect(alert.data.report.findings.length).toBeGreaterThan(0);
  });
});
