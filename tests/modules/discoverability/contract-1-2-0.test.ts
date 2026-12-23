/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Discoverability contract 1.2.0 adoption (campaign 10, lane c10-contract-1.2.0-sb).
 * Spec: docs/campaign-10/CONTRACT_1_2_0_ADOPTION_SPEC.md. The 1.2.0 contract is
 * the vendored Website-Bot #407 blob; transport ids map to the transport
 * surveillance module (#213). Certificates are generated at test time and
 * served by a local TLS server on 127.0.0.1; HTTP answers come from the
 * recorded-fixture double. No real host is contacted.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:tls";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert: vi.fn(async () => undefined) }),
}));
vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/config.js", () => ({ getConfig: () => ({}) }));

import {
  type DiscoverabilityContract,
  DiscoverabilityContractUnavailableError,
  DiscoverabilityContractUnmappedCheckError,
  loadDiscoverabilityContract,
  parseDiscoverabilityContract,
} from "../../../src/modules/web-vitals/discoverability-contract.js";
import { runDiscoverabilityVerification } from "../../../src/modules/web-vitals/discoverability-job.js";
import {
  type DiscoverabilityReport,
  type VerifierDeps,
  verifyDiscoverability,
} from "../../../src/modules/web-vitals/discoverability-verifier.js";
import { TRANSPORT_CHECK_IDS } from "../../../src/modules/web-vitals/transport-checks.js";
import { MemoryTransportStateStore } from "../../../src/modules/web-vitals/transport-state-store.js";
import {
  clientConfig,
  contractPath as contract110Path,
  fakeFetch,
  goodSite,
  ORIGIN,
  page,
  type SiteMap,
  siteSpec,
  vendoredContract,
} from "./fake-site.js";
import { days, loopbackLookup, type Pem, sniServer, type TestCa, TestPki } from "./test-pki.js";

const fixtureDir = new URL("../../fixtures/discoverability/", import.meta.url);
const contract120Path = fileURLToPath(
  new URL("discoverability_check_contract.1.2.0.json", fixtureDir),
);
const contract120Json = readFileSync(contract120Path, "utf8");
const contract120 = (): DiscoverabilityContract =>
  parseDiscoverabilityContract(contract120Json, contract120Path);
const mutated = (change: (doc: Record<string, unknown>) => void): string => {
  const doc = JSON.parse(contract120Json) as Record<string, unknown>;
  change(doc);
  return JSON.stringify(doc);
};

const CANONICAL = "www.site.example";
const APEX = "site.example";
const HSTS = "max-age=31536000; includeSubDomains";
const ALL_TRANSPORT_IDS = Object.values(TRANSPORT_CHECK_IDS);

let pki: TestPki;
let ca: TestCa;
let goodLeaf: Pem;
const servers: Server[] = [];

beforeAll(() => {
  pki = new TestPki();
  ca = pki.createCa("Test Issuer One");
  goodLeaf = pki.issue(ca, [CANONICAL, APEX], days(-1), days(90));
});
afterAll(() => pki.dispose());
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

/** goodSite() plus transport-correct answers: http → https, apex → www, HSTS. */
function healthySite(): SiteMap {
  const to = (location: string) => ({ status: 301, body: "", headers: { location } });
  return {
    ...goodSite(),
    [`http://${CANONICAL}/`]: to(`https://${CANONICAL}/`),
    [`http://${APEX}/`]: to(`https://${APEX}/`),
    [`https://${APEX}/`]: to(`https://${CANONICAL}/`),
    [`${ORIGIN}/`]: { body: page("/"), headers: { "strict-transport-security": HSTS } },
  };
}

const spec = siteSpec({ aliases: [APEX] });

async function verify(
  options: {
    contract?: DiscoverabilityContract;
    site?: SiteMap;
    certs?: Record<string, Pem>;
    transport?: VerifierDeps["transport"];
  } = {},
): Promise<DiscoverabilityReport> {
  const { port, server } = await sniServer(
    options.certs ?? { [CANONICAL]: goodLeaf, [APEX]: goodLeaf },
  );
  servers.push(server);
  return verifyDiscoverability(options.contract ?? contract120(), spec, {
    fetchImpl: fakeFetch(options.site ?? healthySite()),
    lookup: loopbackLookup,
    allowLoopback: true,
    transport: { tlsPort: port, trustedCa: [ca.cert], ...options.transport },
  });
}

describe("vendored 1.2.0 contract fixture", () => {
  it("is byte-identical to the recorded Website-Bot #407 blob, with all seven transport ids", () => {
    const provenance = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("discoverability_check_contract.1.2.0.provenance.json", fixtureDir)),
        "utf8",
      ),
    ) as { blob_sha: string; version: string; source_path: string };
    const bytes = readFileSync(contract120Path);
    const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    expect(blob).toBe(provenance.blob_sha);
    expect(provenance.source_path).toBe("contracts/discoverability_check_contract.json");
    const contract = contract120();
    expect(contract.version).toBe(provenance.version);
    expect(contract.version).toBe("1.2.0");
    expect(contract.checks.map((c) => c.id).filter((id) => id.startsWith("transport."))).toEqual(
      ALL_TRANSPORT_IDS,
    );
  });
});

describe("loader: 1.1.0 and 1.2.0 load, an unsupported version does not", () => {
  it("1.1.0 still loads, and runs no transport checks", async () => {
    const contract = await loadDiscoverabilityContract(contract110Path);
    expect(contract.version).toBe("1.1.0");
    const report = await verifyDiscoverability(vendoredContract(), siteSpec(), {
      fetchImpl: fakeFetch(goodSite()),
      lookup: loopbackLookup,
      allowLoopback: true,
    });
    expect(report.status).toBe("pass");
    expect(report.transport).toBeNull();
  });

  it("1.2.0 loads from a file source", async () => {
    expect((await loadDiscoverabilityContract(contract120Path)).version).toBe("1.2.0");
  });

  for (const version of ["1.0.0", "1.4.0", "2.0.0", "1.2.1", "9.9.9"]) {
    it(`refuses version ${version}`, () => {
      expect(() =>
        parseDiscoverabilityContract(
          mutated((d) => {
            d.version = version;
          }),
          "test",
        ),
      ).toThrow(DiscoverabilityContractUnavailableError);
    });
  }

  it("refuses a 1.2.0 contract with transport checks but no transport block", () => {
    expect(() =>
      parseDiscoverabilityContract(
        mutated((d) => {
          delete d.transport;
        }),
        "test",
      ),
    ).toThrow(/no transport thresholds block/);
  });
});

describe("an id SEO-Bot cannot map fails closed by name", () => {
  const withCheck = (check: Record<string, unknown>) =>
    mutated((d) => {
      d.checks = [...(d.checks as Array<Record<string, unknown>>), check];
    });
  const base = {
    class: "transport",
    scope: "site" as const,
    modes: ["url"],
    requirement: "x",
    rejects: [],
  };

  it("an unknown 1.2.0 id is DISCOVERABILITY_CONTRACT_UNMAPPED_CHECK at load, never a not-run", () => {
    let error: unknown;
    try {
      parseDiscoverabilityContract(withCheck({ ...base, id: "transport.ocsp_stapling" }), "test");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DiscoverabilityContractUnmappedCheckError);
    expect(error).toMatchObject({
      code: "DISCOVERABILITY_CONTRACT_UNMAPPED_CHECK",
      checkIds: ["transport.ocsp_stapling"],
    });
  });

  it("the job reports it as contract unavailable and runs no check", async () => {
    const requests: Array<{ url: string }> = [];
    const outcome = await runDiscoverabilityVerification(clientConfig(), "/contract.json", {
      readFileImpl: async () => withCheck({ ...base, id: "page.future" }),
      fetchImpl: fakeFetch(healthySite(), requests as never),
      lookup: loopbackLookup,
      allowLoopback: true,
    });
    expect(outcome).toMatchObject({ status: "contract_unavailable" });
    expect((outcome as { reason: string }).reason).toContain("page.future");
    expect(requests).toEqual([]);
  });

  it("the verifier refuses an unmapped id handed to it directly", async () => {
    const contract = contract120();
    const extended = { ...contract, checks: [...contract.checks, { ...base, id: "page.future" }] };
    await expect(verifyDiscoverability(extended, spec, {})).rejects.toBeInstanceOf(
      DiscoverabilityContractUnmappedCheckError,
    );
  });

  it("a surveillance mode on an id the module evaluates statelessly fails closed", () => {
    expect(() =>
      parseDiscoverabilityContract(
        mutated((d) => {
          for (const c of d.checks as Array<{ id: string; modes: string[] }>) {
            if (c.id === TRANSPORT_CHECK_IDS.hsts) c.modes = ["surveillance"];
          }
        }),
        "test",
      ),
    ).toThrow(DiscoverabilityContractUnmappedCheckError);
  });
});

describe("1.2.0 against a healthy local stub origin", () => {
  it("passes: no finding, the transport module ran, nothing not-run", async () => {
    const report = await verify();
    expect(report.contractVersion).toBe("1.2.0");
    expect(report.findings).toEqual([]);
    expect(report.status).toBe("pass");
    expect(report.transport?.certificates.map((c) => c.host)).toEqual([CANONICAL, APEX]);
    expect(report.advisories).toEqual([]);
  });

  it("an absent HSTS header is record-only: an info advisory, still a pass", async () => {
    const site = healthySite();
    site[`${ORIGIN}/`] = { body: page("/") };
    const report = await verify({ site });
    expect(report.status).toBe("pass");
    expect(report.findings).toEqual([]);
    expect(report.advisories).toEqual([
      expect.objectContaining({ checkId: TRANSPORT_CHECK_IDS.hsts, severity: "info" }),
    ]);
    expect(report.transport?.hsts).toEqual({ present: false });
  });
});

describe("each transport failure is reported under its 1.2.0 id", () => {
  const failsUnder = (report: DiscoverabilityReport, checkId: string) => {
    expect(report.status).toBe("fail");
    expect(report.findings).toEqual([expect.objectContaining({ checkId, status: "fail" })]);
  };

  it("transport.certificate_valid: an expired certificate", async () => {
    const expired = pki.issue(ca, [CANONICAL], days(-60), days(-1));
    failsUnder(
      await verify({ certs: { [CANONICAL]: expired, [APEX]: goodLeaf } }),
      TRANSPORT_CHECK_IDS.certificateValid,
    );
  });

  it("transport.certificate_expiry: inside the contract's critical window", async () => {
    const soon = pki.issue(ca, [CANONICAL, APEX], days(-1), days(5));
    const report = await verify({ certs: { [CANONICAL]: soon, [APEX]: goodLeaf } });
    failsUnder(report, TRANSPORT_CHECK_IDS.certificateExpiry);
  });

  it("transport.certificate_expiry: inside the warning window is an advisory, not a failure", async () => {
    const leaf = pki.issue(ca, [CANONICAL, APEX], days(-1), days(15));
    const report = await verify({ certs: { [CANONICAL]: leaf, [APEX]: goodLeaf } });
    expect(report.status).toBe("pass");
    expect(report.advisories).toEqual([
      expect.objectContaining({
        checkId: TRANSPORT_CHECK_IDS.certificateExpiry,
        severity: "warning",
      }),
    ]);
  });

  it("transport.https_enforced: http served without a redirect", async () => {
    const site = healthySite();
    site[`http://${CANONICAL}/`] = { body: page("/") };
    failsUnder(await verify({ site }), TRANSPORT_CHECK_IDS.httpsEnforced);
  });

  it("transport.canonical_host_redirect: the apex serves content", async () => {
    const site = healthySite();
    // http://apex goes straight to the canonical origin, so https_enforced holds
    // and only the https apex serving its own content is wrong.
    site[`http://${APEX}/`] = {
      status: 301,
      body: "",
      headers: { location: `https://${CANONICAL}/` },
    };
    site[`https://${APEX}/`] = { body: page("/") };
    failsUnder(await verify({ site }), TRANSPORT_CHECK_IDS.canonicalHostRedirect);
  });

  it("transport.no_mixed_content: an http: script on a public page", async () => {
    const site = healthySite();
    site[`${ORIGIN}/about/`] = {
      body: page("/about/", { head: '<script src="http://cdn.site.example/a.js"></script>' }),
    };
    failsUnder(await verify({ site }), TRANSPORT_CHECK_IDS.noMixedContent);
  });
});

describe("surveillance ids are evaluated with history and never not-run", () => {
  const notRunOrFailed = (report: DiscoverabilityReport, checkId: string) =>
    report.findings.filter((f) => f.checkId === checkId);

  it("certificate_changed reports a change from the recorded history as an info advisory", async () => {
    const store = new MemoryTransportStateStore();
    const transport = { stateStore: store, clientId: "client-1" };
    await verify({ transport });
    const replaced = pki.issue(ca, [CANONICAL, APEX], days(-1), days(80));
    const report = await verify({
      transport,
      certs: { [CANONICAL]: replaced, [APEX]: goodLeaf },
    });
    expect(report.status).toBe("pass");
    expect(report.advisories).toEqual([
      expect.objectContaining({
        checkId: TRANSPORT_CHECK_IDS.certificateChanged,
        severity: "info",
      }),
    ]);
  });

  it("an unreadable history is an advisory: never a not-run failure", async () => {
    const report = await verify({
      transport: {
        clientId: "client-1",
        stateStore: {
          lastCertificates: async () => {
            throw new Error("job_executions unavailable");
          },
          recordCertificates: async () => undefined,
        },
      },
    });
    expect(notRunOrFailed(report, TRANSPORT_CHECK_IDS.certificateChanged)).toEqual([]);
    expect(notRunOrFailed(report, TRANSPORT_CHECK_IDS.certificateExpiry)).toEqual([]);
    expect(report.status).toBe("pass");
    expect(report.advisories).toEqual([
      expect.objectContaining({
        checkId: TRANSPORT_CHECK_IDS.certificateChanged,
        severity: "warning",
        detail: expect.stringContaining("job_executions unavailable"),
      }),
    ]);
  });

  it("without a history store, neither surveillance id produces any not-run", async () => {
    const report = await verify();
    for (const id of [
      TRANSPORT_CHECK_IDS.certificateExpiry,
      TRANSPORT_CHECK_IDS.certificateChanged,
    ]) {
      expect(report.findings.filter((f) => f.checkId === id && f.status === "not_run")).toEqual([]);
    }
  });
});
