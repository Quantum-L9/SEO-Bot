/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Discoverability contract 1.3.0 adoption. 1.3.0 changes one check against
 * 1.2.0: `transport.hsts` is required, with a max-age of at least one year,
 * instead of record-only. The contract is the file SEO-Bot ships.
 * Certificates are generated at test time and served by a local TLS server;
 * HTTP answers come from the recorded-fixture double. No real host is contacted.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:tls";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  sendAlert: vi.fn(async (_alert: unknown) => undefined),
  contractSource: "",
}));
vi.mock("../../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert: hoisted.sendAlert }),
}));
vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/config.js", () => ({
  getConfig: () => ({
    DISCOVERABILITY_CONTRACT_SOURCE: hoisted.contractSource,
    SEARCH_SUBMISSION_DRY_RUN: true,
    SEARCH_SUBMISSION_MAX_URLS: 100,
  }),
}));

import type { Job } from "bullmq";
import { submitVerifiedSite } from "../../../src/modules/serp-intelligence/discoverability-monitor.js";
import {
  BUNDLED_CONTRACT,
  DiscoverabilityContractUnavailableError,
  loadDiscoverabilityContract,
  parseDiscoverabilityContract,
} from "../../../src/modules/web-vitals/discoverability-contract.js";
import {
  type DiscoverabilityReport,
  verifyDiscoverability,
} from "../../../src/modules/web-vitals/discoverability-verifier.js";
import { TRANSPORT_CHECK_IDS } from "../../../src/modules/web-vitals/transport-checks.js";
import { InMemorySubmissionReceiptStore } from "../../../src/services/submission-ledger.js";
import { fakeFetch, goodSite, ORIGIN, page, type SiteMap, siteSpec } from "./fake-site.js";
import { days, loopbackLookup, sniServer, type TestCa, TestPki } from "./test-pki.js";

const fixturePath = (name: string) =>
  fileURLToPath(new URL(`../../fixtures/discoverability/${name}`, import.meta.url));
/** 1.3.0 is the file SEO-Bot ships; the earlier versions are fixtures. */
const contractPath = (version: string) =>
  version === "1.3.0"
    ? fileURLToPath(BUNDLED_CONTRACT.file)
    : fixturePath(`discoverability_check_contract.${version}.json`);
const contractDoc = (version: string) =>
  JSON.parse(readFileSync(contractPath(version), "utf8")) as {
    version: string;
    checks: Array<{ id: string; requirement: string; rejects: string[] }>;
  };

const CANONICAL = "www.site.example";
const APEX = "site.example";
const ONE_YEAR = "max-age=31536000";
const ALL_TRANSPORT_IDS = Object.values(TRANSPORT_CHECK_IDS);

let pki: TestPki;
let ca: TestCa;
let server: Server;
let port: number;

beforeAll(async () => {
  pki = new TestPki();
  ca = pki.createCa("Test Issuer One");
  const leaf = pki.issue(ca, [CANONICAL, APEX], days(-1), days(90));
  ({ port, server } = await sniServer({ [CANONICAL]: leaf, [APEX]: leaf }));
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  pki.dispose();
});

/** A transport-correct site whose origin root answers with `hsts`, or without the header. */
function siteWithHsts(hsts: string | null): SiteMap {
  const to = (location: string) => ({ status: 301, body: "", headers: { location } });
  return {
    ...goodSite(),
    [`http://${CANONICAL}/`]: to(`https://${CANONICAL}/`),
    [`http://${APEX}/`]: to(`https://${APEX}/`),
    [`https://${APEX}/`]: to(`https://${CANONICAL}/`),
    [`${ORIGIN}/`]: {
      body: page("/"),
      ...(hsts === null ? {} : { headers: { "strict-transport-security": hsts } }),
    },
  };
}

const verifierDeps = (hsts: string | null) => ({
  fetchImpl: fakeFetch(siteWithHsts(hsts)),
  lookup: loopbackLookup,
  allowLoopback: true,
  transport: { tlsPort: port, trustedCa: [ca.cert] },
});

async function verify(version: string, hsts: string | null): Promise<DiscoverabilityReport> {
  const contract = await loadDiscoverabilityContract(contractPath(version));
  return verifyDiscoverability(contract, siteSpec({ aliases: [APEX] }), verifierDeps(hsts));
}

describe("the 1.3.0 contract SEO-Bot ships", () => {
  it("is Website-Bot's file at the named commit, byte for byte", () => {
    const bytes = readFileSync(BUNDLED_CONTRACT.file);
    // The git object id of the file at that commit, read from Website-Bot on 2026-12-30.
    const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    expect(blob).toBe("2bf0909feab8d73f2a64afe42a1938078f1e2ce3");
    expect(BUNDLED_CONTRACT.commit).toBe("9a7958e56793643ba903ebaa3fa9e4decf5baf6e");
    expect(contractDoc("1.3.0").version).toBe("1.3.0");
  });

  it("loads without a network, equal to the file read from a URL before", async () => {
    const fetchImpl = vi.fn(async () => new Response(readFileSync(BUNDLED_CONTRACT.file, "utf8")));
    const url = `https://raw.githubusercontent.com/${BUNDLED_CONTRACT.repository}/${BUNDLED_CONTRACT.commit}/${BUNDLED_CONTRACT.path}`;
    const lookup = async () => [{ address: "140.82.112.3", family: 4 }];
    const before = await loadDiscoverabilityContract(url, { fetchImpl, lookup });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await loadDiscoverabilityContract("bundled", { fetchImpl, lookup })).toEqual(before);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("is refused when a single character of it was changed", async () => {
    const readFileImpl = async (path: string) =>
      readFileSync(path, "utf8").replace("max-age", "max-agf");
    await expect(loadDiscoverabilityContract("bundled", { readFileImpl })).rejects.toThrow(
      /discoverability contract unavailable \(bundled\): the shipped file has SHA-256/,
    );
  });

  it("is refused when it is missing", async () => {
    const readFileImpl = async () => {
      throw new Error("ENOENT");
    };
    await expect(loadDiscoverabilityContract("bundled", { readFileImpl })).rejects.toBeInstanceOf(
      DiscoverabilityContractUnavailableError,
    );
  });

  it("differs from 1.2.0 only in the version and the transport.hsts criterion", () => {
    const next = contractDoc("1.3.0");
    const hsts = contractDoc("1.2.0").checks.find((c) => c.id === TRANSPORT_CHECK_IDS.hsts);
    expect(hsts?.rejects).toEqual([]);
    const asPrevious = {
      ...next,
      version: "1.2.0",
      checks: next.checks.map((c) => (c.id === TRANSPORT_CHECK_IDS.hsts ? hsts : c)),
    };
    expect(asPrevious).toEqual(contractDoc("1.2.0"));
  });
});

describe("loader", () => {
  it("1.3.0 loads from a file source, with all seven transport ids", async () => {
    const contract = await loadDiscoverabilityContract(contractPath("1.3.0"));
    expect(contract.version).toBe("1.3.0");
    expect(contract.checks.map((c) => c.id).filter((id) => id.startsWith("transport."))).toEqual(
      ALL_TRANSPORT_IDS,
    );
  });

  for (const version of ["1.3.1", "1.4.0", "9.9.9"]) {
    it(`refuses version ${version}`, () => {
      const raw = JSON.stringify({ ...contractDoc("1.3.0"), version });
      expect(() => parseDiscoverabilityContract(raw, "test")).toThrow(
        DiscoverabilityContractUnavailableError,
      );
    });
  }

  it("refuses a 1.3.0 document that does not declare the check it requires", () => {
    const doc = contractDoc("1.3.0");
    const checks = doc.checks.filter((c) => c.id !== TRANSPORT_CHECK_IDS.hsts);
    expect(() => parseDiscoverabilityContract(JSON.stringify({ ...doc, checks }), "test")).toThrow(
      /requires HSTS but declares no transport\.hsts check/,
    );
  });
});

describe("search submission under 1.3.0", () => {
  async function submit(hsts: string | null) {
    hoisted.sendAlert.mockClear();
    hoisted.contractSource = contractPath("1.3.0");
    const adapter = {
      mechanism: "indexnow" as const,
      missingConfiguration: () => [],
      submit: vi.fn(async () => ({
        mechanism: "indexnow" as const,
        status: "submitted" as const,
        responses: [200],
      })),
    };
    const store = new InMemorySubmissionReceiptStore();
    const discoverability = { ...siteSpec({ aliases: [APEX] }), capabilities: { submit: true } };
    const data = { clientId: "c1", clientDomain: APEX, clientConfig: { discoverability } };
    await submitVerifiedSite({ data } as unknown as Job, {
      store,
      adapters: [adapter],
      verifier: verifierDeps(hsts),
    });
    return { adapter, store };
  }

  it("a site with valid HSTS is submitted", async () => {
    const { adapter, store } = await submit(ONE_YEAR);
    expect(adapter.submit).toHaveBeenCalledTimes(1);
    expect(store.receipts).toHaveLength(1);
    expect(hoisted.sendAlert).not.toHaveBeenCalled();
  });

  it("a site without HSTS is not submitted, and the operator is alerted", async () => {
    const { adapter, store } = await submit(null);
    expect(adapter.submit).not.toHaveBeenCalled();
    expect(store.receipts).toHaveLength(0);
    expect(hoisted.sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ severity: "critical" }),
    );
  });
});

describe("transport.hsts is required under 1.3.0", () => {
  for (const value of [
    ONE_YEAR,
    "max-age=63072000",
    "includeSubDomains; Max-Age=31536000",
    'max-age="31536000"; preload',
  ]) {
    it(`passes, with every check run: ${value}`, async () => {
      const report = await verify("1.3.0", value);
      expect(report.contractVersion).toBe("1.3.0");
      expect(report.findings).toEqual([]);
      expect(report.advisories).toEqual([]);
      expect(report.status).toBe("pass");
      expect(report.transport?.certificates.map((c) => c.host)).toEqual([CANONICAL, APEX]);
      expect(report.transport?.hsts).toEqual({ present: true, value });
    });
  }

  const rejected: Array<[string, string | null, RegExp]> = [
    ["an absent header", null, /HSTS absent/],
    ["no max-age", "includeSubDomains", /no single valid max-age/],
    ["a non-numeric max-age", "max-age=1year", /no single valid max-age/],
    ["a repeated max-age", `max-age=0; ${ONE_YEAR}`, /no single valid max-age/],
    ["a max-age one second below a year", "max-age=31535999", /31535999 is below 31536000/],
    ["max-age=0", "max-age=0", /0 is below 31536000/],
  ];
  for (const [name, value, detail] of rejected) {
    it(`fails on ${name}`, async () => {
      const report = await verify("1.3.0", value);
      expect(report.status).toBe("fail");
      expect(report.findings).toEqual([
        {
          checkId: TRANSPORT_CHECK_IDS.hsts,
          url: `${ORIGIN}/`,
          status: "fail",
          detail: expect.stringMatching(detail),
        },
      ]);
      expect(report.advisories).toEqual([]);
      expect(report.transport?.status).toBe("fail");
    });
  }
});

describe("transport.hsts stays record-only under 1.2.0", () => {
  it("an absent header is an info advisory, still a pass", async () => {
    const report = await verify("1.2.0", null);
    expect(report.status).toBe("pass");
    expect(report.findings).toEqual([]);
    expect(report.advisories).toEqual([
      expect.objectContaining({ checkId: TRANSPORT_CHECK_IDS.hsts, severity: "info" }),
    ]);
  });

  it("a short max-age is recorded and reported nowhere", async () => {
    const report = await verify("1.2.0", "max-age=300");
    expect(report.status).toBe("pass");
    expect(report.findings).toEqual([]);
    expect(report.advisories).toEqual([]);
    expect(report.transport?.hsts).toEqual({ present: true, value: "max-age=300" });
  });
});
