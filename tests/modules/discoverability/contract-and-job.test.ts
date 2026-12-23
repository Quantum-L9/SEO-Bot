/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Fail-closed loading of Website-Bot's check contract and of the client site
 * spec, provenance of the vendored contract fixture, the QAP canonical-origin
 * fixture, and the notification path for verifier outcomes.
 */

import { createHash } from "node:crypto";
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
  CONTRACT_UNAVAILABLE_ID,
  notifyVerificationOutcome,
  runDiscoverabilityVerification,
  SITE_SPEC_UNAVAILABLE_ID,
} from "../../../src/modules/web-vitals/discoverability-job.js";
import { monitoringTargetFromClient } from "../../../src/modules/web-vitals/discoverability-site-spec.js";
import {
  clientConfig,
  contractPath,
  fakeFetch,
  goodSite,
  ORIGIN,
  page,
  publicLookup,
  type SiteMap,
  sitemap,
} from "./fake-site.js";

const fixtureDir = new URL("../../fixtures/discoverability/", import.meta.url);
const contractJson = readFileSync(contractPath, "utf8");
const CONTRACT_URL =
  "https://raw.githubusercontent.com/Quantum-L9/Website-Bot/0a24fca93431c5073dbfccc92c4008c5c56f8718/contracts/discoverability_check_contract.json";

function mutated(change: (doc: Record<string, unknown>) => void): string {
  const doc = JSON.parse(contractJson) as Record<string, unknown>;
  change(doc);
  return JSON.stringify(doc);
}

beforeEach(() => sendAlert.mockClear());

describe("vendored contract fixture", () => {
  it("is byte-identical to the recorded Website-Bot blob", () => {
    const provenance = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("discoverability_check_contract.provenance.json", fixtureDir)),
        "utf8",
      ),
    ) as { blob_sha: string; source_path: string; version: string };
    const bytes = readFileSync(contractPath);
    const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    expect(blob).toBe(provenance.blob_sha);
    expect(provenance.source_path).toBe("contracts/discoverability_check_contract.json");
    expect(JSON.parse(bytes.toString()).version).toBe(provenance.version);
  });
});

describe("contract loader — fails closed", () => {
  it("loads and validates the contract from a pinned https source", async () => {
    const contract = await loadDiscoverabilityContract(CONTRACT_URL, {
      lookup: publicLookup,
      fetchImpl: fakeFetch({ [CONTRACT_URL]: { body: contractJson } }),
    });
    expect(contract.schema).toBe("l9.discoverability-check-contract/v1");
    expect(contract.checks).toHaveLength(17);
    expect(contract.protected_statuses).toEqual([401, 403, 404, 410]);
  });

  it("loads from an absolute file path", async () => {
    expect((await loadDiscoverabilityContract(contractPath)).version).toBe("1.1.0");
  });

  const failures: Array<[string, string | undefined, SiteMap]> = [
    ["unconfigured", undefined, {}],
    ["unreachable (404)", CONTRACT_URL, {}],
    ["not JSON", CONTRACT_URL, { [CONTRACT_URL]: { body: "checks: [" } }],
    [
      "a different schema id",
      CONTRACT_URL,
      {
        [CONTRACT_URL]: {
          body: mutated((d) => {
            d.schema = "l9.discoverability-check-contract/v2";
          }),
        },
      },
    ],
    [
      "version 1.0.0 (noindex counted as protection; superseded by 1.1.0)",
      CONTRACT_URL,
      {
        [CONTRACT_URL]: {
          body: mutated((d) => {
            d.version = "1.0.0";
          }),
        },
      },
    ],
    [
      "an unsupported major version",
      CONTRACT_URL,
      {
        [CONTRACT_URL]: {
          body: mutated((d) => {
            d.version = "2.0.0";
          }),
        },
      },
    ],
    [
      "missing an implemented check (coverage unknown)",
      CONTRACT_URL,
      {
        [CONTRACT_URL]: {
          body: mutated((d) => {
            d.checks = (d.checks as Array<{ id: string }>).filter((c) => c.id !== "jsonld.facts");
          }),
        },
      },
    ],
    [
      "declaring a check without url mode",
      CONTRACT_URL,
      {
        [CONTRACT_URL]: {
          body: mutated((d) => {
            for (const c of d.checks as Array<{ id: string; modes: string[] }>) {
              if (c.id === "page.canonical") c.modes = ["directory"];
            }
          }),
        },
      },
    ],
    ["a plain-http source", "http://example.com/contract.json", {}],
  ];

  for (const [name, source, site] of failures) {
    it(`rejects a contract that is ${name}`, async () => {
      await expect(
        loadDiscoverabilityContract(source, { lookup: publicLookup, fetchImpl: fakeFetch(site) }),
      ).rejects.toBeInstanceOf(DiscoverabilityContractUnavailableError);
    });
  }

  it("never runs the checks when the contract is unavailable, and alerts critically", async () => {
    const requests: Array<{ url: string }> = [];
    const outcome = await runDiscoverabilityVerification(clientConfig(), undefined, {
      lookup: publicLookup,
      fetchImpl: fakeFetch(goodSite(), requests as never),
    });
    expect(outcome.status).toBe("contract_unavailable");
    expect(requests).toHaveLength(0);
    await notifyVerificationOutcome("site.example", outcome);
    expect(sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "critical",
        data: expect.objectContaining({ checkId: CONTRACT_UNAVAILABLE_ID }),
      }),
    );
  });
});

describe("site spec — fails closed", () => {
  it("refuses to verify a client that declares no site spec, and alerts critically", async () => {
    const outcome = await runDiscoverabilityVerification({ targetKeywords: [] }, contractPath, {
      lookup: publicLookup,
      fetchImpl: fakeFetch(goodSite()),
    });
    expect(outcome.status).toBe("site_spec_unavailable");
    await notifyVerificationOutcome("site.example", outcome);
    expect(sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ checkId: SITE_SPEC_UNAVAILABLE_ID }),
      }),
    );
  });

  it("rejects an invalid site spec (a page both protected and indexable)", async () => {
    const config = {
      discoverability: {
        ...clientConfig().discoverability,
        pages: [{ path: "/a/", indexable: true, protected: true }],
      },
    };
    const outcome = await runDiscoverabilityVerification(config, contractPath);
    expect(outcome).toMatchObject({ status: "site_spec_unavailable" });
  });

  it("monitoring falls back to https://<domain> without a spec, and uses the declared origin with one", () => {
    expect(monitoringTargetFromClient("site.example", {})).toEqual({
      productionOrigin: "https://site.example",
      hostAliases: [],
    });
    expect(
      monitoringTargetFromClient("site.example", clientConfig({ aliases: ["Old.Example"] })),
    ).toEqual({ productionOrigin: ORIGIN, hostAliases: ["old.example"] });
  });

  it("a spec written for the address the site has moved away from names no origin", () => {
    const moved = (host: string) => ({
      ...clientConfig({ aliases: ["Old.Example"] }),
      former_addresses: [{ host, movedAt: "2026-12-20T12:00:00.000Z", contractId: "c" }],
    });
    expect(monitoringTargetFromClient("real.example", moved(new URL(ORIGIN).host))).toEqual({
      productionOrigin: "https://real.example",
      hostAliases: ["old.example"],
    });
    expect(
      monitoringTargetFromClient("real.example", moved("other.vercel.app")).productionOrigin,
    ).toBe(ORIGIN);
  });
});

describe("QAP fixture — canonical origin serving a different site", () => {
  const qap = JSON.parse(
    readFileSync(fileURLToPath(new URL("qap-concept-d-20261204.json", fixtureDir)), "utf8"),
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
    const config = clientConfig({
      origin: qap.servedOrigin,
      // The canonical host is declared, so its content may be fetched and compared.
      aliases: [new URL(qap.canonicalOrigin).hostname],
      pages: qap.routes.map((path) => ({ path, indexable: true })),
    });
    const outcome = await runDiscoverabilityVerification(config, contractPath, {
      lookup: publicLookup,
      fetchImpl: fakeFetch(qapSite()),
    });
    if (outcome.status !== "verified") throw new Error(`expected verified, got ${outcome.status}`);
    const findings = outcome.report.findings;
    expect(findings).toContainEqual({
      checkId: "robots.names_sitemap",
      url: `${qap.servedOrigin}/robots.txt`,
      status: "fail",
      detail: `Sitemap ${qap.canonicalOrigin}/sitemap.xml is not an absolute URL on ${qap.servedOrigin}`,
    });
    const mismatches = findings.filter((f) =>
      f.detail.startsWith("canonical origin serves different content"),
    );
    expect(mismatches).toHaveLength(qap.routes.length);
    expect(mismatches.every((f) => f.checkId === "page.canonical")).toBe(true);
    expect(outcome.report.status).toBe("fail");
    await notifyVerificationOutcome("quantumaipartners.com", outcome);
    expect(sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ severity: "critical", module: "web-vitals" }),
    );
  });
});

describe("notification path", () => {
  it("stays silent on a clean pass", async () => {
    const outcome = await runDiscoverabilityVerification(clientConfig(), contractPath, {
      lookup: publicLookup,
      fetchImpl: fakeFetch(goodSite()),
    });
    expect(outcome).toMatchObject({ status: "verified", report: { status: "pass" } });
    await notifyVerificationOutcome("site.example", outcome);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("alerts with check id, URL and evidence for every violation", async () => {
    const site = goodSite();
    delete site[`${ORIGIN}/robots.txt`];
    const outcome = await runDiscoverabilityVerification(clientConfig(), contractPath, {
      lookup: publicLookup,
      fetchImpl: fakeFetch(site),
    });
    await notifyVerificationOutcome("site.example", outcome);
    const alert = sendAlert.mock.calls[0]?.[0] as unknown as {
      message: string;
      data: { report: { findings: unknown[] } };
    };
    expect(alert.message).toContain(
      `[robots.present FAIL] ${ORIGIN}/robots.txt: robots.txt: HTTP 404`,
    );
    expect(alert.data.report.findings.length).toBeGreaterThan(0);
  });
});
