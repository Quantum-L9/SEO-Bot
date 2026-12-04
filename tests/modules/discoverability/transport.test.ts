/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Transport surveillance (campaign 10, F-012). Spec:
 * docs/campaign-10/TRANSPORT_SURVEILLANCE_SPEC.md. Certificates are generated
 * at test time and served by a local TLS server on 127.0.0.1 by SNI; HTTP
 * answers come from the recorded-fixture double. No real host is contacted.
 */

import type { Server } from "node:tls";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sendAlert = vi.hoisted(() => vi.fn(async (_alert: unknown) => undefined));
vi.mock("../../../src/services/notifications.js", () => ({
  getNotificationService: () => ({ sendAlert }),
}));
vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/config.js", () => ({ getConfig: () => ({}) }));

import {
  notifyTransportReport,
  runTransportVerification,
} from "../../../src/modules/web-vitals/discoverability-job.js";
import {
  apexWwwTwin,
  insecureSubresources,
  TRANSPORT_CHECK_IDS,
  type TransportDeps,
  type TransportFinding,
  verifyTransport,
} from "../../../src/modules/web-vitals/transport-checks.js";
import {
  certificatesFromMetadata,
  MemoryTransportStateStore,
} from "../../../src/modules/web-vitals/transport-state-store.js";
import {
  clientConfig,
  fakeFetch,
  ORIGIN,
  page,
  type RecordedRequest,
  type SiteMap,
  siteSpec,
} from "./fake-site.js";
import { days, loopbackLookup, type Pem, sniServer, type TestCa, TestPki } from "./test-pki.js";

const CANONICAL = "www.site.example";
const APEX = "site.example";
const HSTS = "max-age=31536000; includeSubDomains";

let pki: TestPki;
let caOne: TestCa;
let caTwo: TestCa;
let goodLeaf: Pem;
const servers: Server[] = [];

beforeAll(() => {
  pki = new TestPki();
  caOne = pki.createCa("Test Issuer One");
  caTwo = pki.createCa("Test Issuer Two");
  goodLeaf = pki.issue(caOne, [CANONICAL, APEX], days(-1), days(90));
});

afterAll(() => pki.dispose());

beforeEach(() => sendAlert.mockClear());

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

/** A transport-correct site: http → https, apex → www, HSTS, no mixed content. */
function transportSite(): SiteMap {
  const to = (location: string) => ({ status: 301, body: "", headers: { location } });
  return {
    [`http://${CANONICAL}/`]: to(`https://${CANONICAL}/`),
    [`http://${APEX}/`]: to(`https://${APEX}/`),
    [`https://${APEX}/`]: to(`https://${CANONICAL}/`),
    [`${ORIGIN}/`]: { body: page("/"), headers: { "strict-transport-security": HSTS } },
    [`${ORIGIN}/about/`]: { body: page("/about/") },
  };
}

const spec = siteSpec({ aliases: [APEX] });

async function run(
  options: {
    site?: SiteMap;
    certs?: Record<string, Pem>;
    deps?: Partial<TransportDeps>;
    requests?: RecordedRequest[];
    spec?: typeof spec;
  } = {},
) {
  const { port, server } = await sniServer(
    options.certs ?? { [CANONICAL]: goodLeaf, [APEX]: goodLeaf },
  );
  servers.push(server);
  return verifyTransport(options.spec ?? spec, {
    fetchImpl: fakeFetch(options.site ?? transportSite(), options.requests),
    lookup: loopbackLookup,
    allowLoopback: true,
    tlsPort: port,
    trustedCa: [caOne.cert, caTwo.cert],
    ...options.deps,
  });
}

const byCheck = (findings: TransportFinding[], checkId: string) =>
  findings.filter((f) => f.checkId === checkId);

describe("known-good origin", () => {
  it("passes with no finding, records both certificates and HSTS", async () => {
    const report = await run();
    expect(report.findings).toEqual([]);
    expect(report.status).toBe("pass");
    expect(report.certificates.map((c) => c.host)).toEqual([CANONICAL, APEX]);
    expect(report.certificates[0]?.issuer).toContain("Test Issuer One");
    expect(report.hsts).toEqual({ present: true, value: HSTS });
  });
});

describe("(a) certificate validity: the verdict never disables verification", () => {
  async function rejected(leaf: Pem) {
    const report = await run({ certs: { [CANONICAL]: leaf, [APEX]: goodLeaf } });
    const [finding] = byCheck(report.findings, TRANSPORT_CHECK_IDS.certificateValid);
    expect(report.status).toBe("fail");
    expect(finding).toMatchObject({ status: "fail", severity: "critical", url: `${ORIGIN}/` });
    return finding;
  }

  it("an expired certificate fails, with inspected evidence", async () => {
    const finding = await rejected(pki.issue(caOne, [CANONICAL], days(-60), days(-1)));
    expect(finding?.evidence?.code).toBe("CERT_HAS_EXPIRED");
    expect(finding?.evidence?.issuer).toContain("Test Issuer One");
  });

  it("a certificate for another hostname fails", async () => {
    const finding = await rejected(pki.issue(caOne, ["other.example"], days(-1), days(90)));
    expect(finding?.evidence?.code).toBe("ERR_TLS_CERT_ALTNAME_INVALID");
  });

  it("a self-signed certificate fails although the inspection socket reads it", async () => {
    const finding = await rejected(pki.selfSigned(CANONICAL));
    expect(finding?.evidence?.code).toBe("DEPTH_ZERO_SELF_SIGNED_CERT");
    expect(finding?.evidence?.subject).toContain(CANONICAL);
  });

  it("an alias certificate is checked against the alias hostname", async () => {
    const canonicalOnly = pki.issue(caOne, [CANONICAL], days(-1), days(90));
    const report = await run({ certs: { [CANONICAL]: goodLeaf, [APEX]: canonicalOnly } });
    expect(byCheck(report.findings, TRANSPORT_CHECK_IDS.certificateValid)).toMatchObject([
      { url: `https://${APEX}/`, evidence: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } },
    ]);
  });

  it("a host that resolves to a forbidden address is never contacted", async () => {
    const report = await run({ deps: { lookup: async () => [{ address: "10.0.0.7" }] } });
    const findings = byCheck(report.findings, TRANSPORT_CHECK_IDS.certificateValid);
    expect(findings.map((f) => f.status)).toEqual(["not_run", "not_run"]);
    expect(findings[0]?.detail).toContain("10.0.0.7 is forbidden");
    expect(report.certificates).toEqual([]);
  });
});

describe("(b) expiry window", () => {
  it("20 days left is a warning that does not fail the run", async () => {
    const leaf = pki.issue(caOne, [CANONICAL, APEX], days(-1), days(20));
    const report = await run({ certs: { [CANONICAL]: leaf, [APEX]: goodLeaf } });
    expect(byCheck(report.findings, TRANSPORT_CHECK_IDS.certificateExpiry)).toMatchObject([
      { status: "warn", severity: "warning", url: `${ORIGIN}/`, evidence: { daysLeft: 19 } },
    ]);
    expect(report.status).toBe("pass");
    expect(report.severity).toBe("warning");
  });

  it("6 days left is critical", async () => {
    const leaf = pki.issue(caOne, [CANONICAL, APEX], days(-1), days(6));
    const report = await run({ certs: { [CANONICAL]: leaf, [APEX]: goodLeaf } });
    expect(byCheck(report.findings, TRANSPORT_CHECK_IDS.certificateExpiry)).toMatchObject([
      { status: "fail", severity: "critical" },
    ]);
    expect(report.status).toBe("fail");
  });

  it("a critical window wider than the warning window still fires", async () => {
    const leaf = pki.issue(caOne, [CANONICAL, APEX], days(-1), days(6));
    const report = await run({
      certs: { [CANONICAL]: leaf, [APEX]: goodLeaf },
      deps: { warnDays: 5, criticalDays: 7 },
    });
    expect(byCheck(report.findings, TRANSPORT_CHECK_IDS.certificateExpiry)).toMatchObject([
      { status: "fail", severity: "critical" },
    ]);
  });

  it("the window is configurable", async () => {
    const leaf = pki.issue(caOne, [CANONICAL, APEX], days(-1), days(20));
    const certs = { [CANONICAL]: leaf, [APEX]: goodLeaf };
    const quiet = await run({ certs, deps: { warnDays: 14, criticalDays: 3 } });
    expect(byCheck(quiet.findings, TRANSPORT_CHECK_IDS.certificateExpiry)).toEqual([]);
    const loud = await run({ certs, deps: { warnDays: 60, criticalDays: 30 } });
    expect(byCheck(loud.findings, TRANSPORT_CHECK_IDS.certificateExpiry)[0]?.severity).toBe(
      "critical",
    );
  });
});

describe("(c) certificate change between runs", () => {
  it("a changed issuer is informational, with the old and new values", async () => {
    const store = new MemoryTransportStateStore();
    const deps = { stateStore: store, clientId: "client-1" };
    const first = await run({ deps });
    expect(byCheck(first.findings, TRANSPORT_CHECK_IDS.certificateChanged)).toEqual([]);

    const reissued = pki.issue(caTwo, [CANONICAL, APEX], days(-1), days(90));
    const second = await run({ certs: { [CANONICAL]: reissued, [APEX]: goodLeaf }, deps });
    const [changed] = byCheck(second.findings, TRANSPORT_CHECK_IDS.certificateChanged);
    expect(changed).toMatchObject({ status: "info", severity: "info", url: `${ORIGIN}/` });
    expect(changed?.detail).toContain("Test Issuer One");
    expect(changed?.detail).toContain("Test Issuer Two");
    expect(changed?.evidence).toMatchObject({
      old: { issuer: expect.stringContaining("Test Issuer One") },
      new: { issuer: expect.stringContaining("Test Issuer Two") },
    });
    expect(second.status).toBe("pass");
    expect(store.rows).toHaveLength(2);
  });

  it("a host that failed one run keeps its last-seen certificate for the next", async () => {
    const store = new MemoryTransportStateStore();
    const deps = { stateStore: store, clientId: "client-1" };
    await run({ deps });
    const canonicalOnly = pki.issue(caOne, [CANONICAL], days(-1), days(90));
    const broken = await run({ certs: { [CANONICAL]: goodLeaf, [APEX]: canonicalOnly }, deps });
    expect(byCheck(broken.findings, TRANSPORT_CHECK_IDS.certificateValid)).toHaveLength(1);
    expect(
      store.rows
        .at(-1)
        ?.certificates.map((c) => c.host)
        .sort(),
    ).toEqual([APEX, CANONICAL]);

    const reissued = pki.issue(caTwo, [APEX], days(-1), days(90));
    const back = await run({ certs: { [CANONICAL]: goodLeaf, [APEX]: reissued }, deps });
    expect(byCheck(back.findings, TRANSPORT_CHECK_IDS.certificateChanged)).toMatchObject([
      { url: `https://${APEX}/`, status: "info" },
    ]);
  });

  it("an unchanged certificate records nothing new to report", async () => {
    const deps = { stateStore: new MemoryTransportStateStore(), clientId: "client-1" };
    await run({ deps });
    const again = await run({ deps });
    expect(again.findings).toEqual([]);
  });

  it("an unreadable store is reported, never a silent pass", async () => {
    const report = await run({
      deps: {
        clientId: "client-1",
        stateStore: {
          lastCertificates: async () => {
            throw new Error("database down");
          },
          recordCertificates: async () => undefined,
        },
      },
    });
    expect(byCheck(report.findings, TRANSPORT_CHECK_IDS.certificateChanged)).toMatchObject([
      { status: "not_run" },
    ]);
  });

  it("stored rows round-trip through the job_executions metadata shape", () => {
    const cert = {
      host: CANONICAL,
      fingerprint256: "AA:BB",
      issuer: "O=Test Issuer One",
      subject: `CN=${CANONICAL}`,
      validTo: "2027-01-01T00:00:00.000Z",
    };
    expect(
      certificatesFromMetadata({ kind: "transport_certificates", certificates: [cert] }),
    ).toEqual([cert]);
    expect(certificatesFromMetadata({ kind: "outcome_report" })).toBeNull();
  });
});

describe("(d) https enforcement", () => {
  it("http:// answering 200 is not enforcement", async () => {
    const site = { ...transportSite(), [`http://${CANONICAL}/`]: { body: page("/") } };
    const report = await run({ site });
    expect(byCheck(report.findings, TRANSPORT_CHECK_IDS.httpsEnforced)).toMatchObject([
      { status: "fail", url: `http://${CANONICAL}/` },
    ]);
  });

  it("a redirect loop fails", async () => {
    const site: SiteMap = {
      ...transportSite(),
      [`http://${CANONICAL}/`]: { status: 301, body: "", headers: { location: `http://${APEX}/` } },
      [`http://${APEX}/`]: { status: 301, body: "", headers: { location: `http://${CANONICAL}/` } },
    };
    const report = await run({ site });
    const findings = byCheck(report.findings, TRANSPORT_CHECK_IDS.httpsEnforced);
    expect(findings.map((f) => f.url)).toEqual([`http://${CANONICAL}/`, `http://${APEX}/`]);
    expect(findings[0]?.detail).toContain("redirect loop");
  });

  it("a temporary redirect and a third hop both fail", async () => {
    const temporary = {
      ...transportSite(),
      [`http://${CANONICAL}/`]: { status: 302, body: "", headers: { location: `${ORIGIN}/` } },
    };
    const [first] = byCheck(
      (await run({ site: temporary })).findings,
      TRANSPORT_CHECK_IDS.httpsEnforced,
    );
    expect(first?.detail).toContain("302, not 301 or 308");

    const threeHops = {
      ...transportSite(),
      [`http://${APEX}/`]: { status: 308, body: "", headers: { location: `http://${APEX}/a` } },
      [`http://${APEX}/a`]: { status: 308, body: "", headers: { location: `https://${APEX}/` } },
    };
    const [second] = byCheck(
      (await run({ site: threeHops })).findings,
      TRANSPORT_CHECK_IDS.httpsEnforced,
    );
    expect(second?.detail).toContain("more than 2 hops");
  });

  it("a redirect to an undeclared host is refused by the outbound guard", async () => {
    const requests: RecordedRequest[] = [];
    const site = {
      ...transportSite(),
      [`http://${CANONICAL}/`]: {
        status: 301,
        body: "",
        headers: { location: "https://elsewhere.example/" },
      },
    };
    const report = await run({ site, requests });
    expect(byCheck(report.findings, TRANSPORT_CHECK_IDS.httpsEnforced)[0]?.detail).toContain(
      "not an allowed destination",
    );
    expect(requests.some((r) => r.url.includes("elsewhere.example"))).toBe(false);
  });
});

describe("(e) canonical-domain redirect", () => {
  it("an apex that answers 200 instead of redirecting fails", async () => {
    const site = { ...transportSite(), [`https://${APEX}/`]: { body: page("/") } };
    const report = await run({ site });
    expect(byCheck(report.findings, TRANSPORT_CHECK_IDS.canonicalHostRedirect)).toMatchObject([
      { status: "fail", url: `https://${APEX}/` },
    ]);
  });
});

describe("(e) which host is the apex/www twin", () => {
  it("derives the twin only where an apex/www pair exists or is declared", () => {
    expect(apexWwwTwin("www.site.example", [])).toBe("site.example");
    expect(apexWwwTwin("site.example", [])).toBe("www.site.example");
    expect(apexWwwTwin("shop.site.example", [])).toBeNull();
    expect(apexWwwTwin("example.co.uk", [])).toBeNull();
    expect(apexWwwTwin("example.co.uk", ["www.example.co.uk"])).toBe("www.example.co.uk");
  });
});

describe("(f) mixed content", () => {
  it("http: subresources on an https page fail, each listed", async () => {
    const insecure = page("/about/").replace(
      "</head>",
      [
        '<link rel="stylesheet" href="http://cdn.example/site.css">',
        '<link rel="icon" href="http://cdn.example/favicon.ico">',
        "<style>.hero{background:url('http://cdn.example/hero.jpg')}</style>",
        "</head>",
      ].join(""),
    );
    const site = { ...transportSite(), [`${ORIGIN}/about/`]: { body: insecure } };
    const report = await run({ site });
    const [finding] = byCheck(report.findings, TRANSPORT_CHECK_IDS.noMixedContent);
    expect(finding).toMatchObject({ status: "fail", url: `${ORIGIN}/about/` });
    expect(finding?.evidence?.subresources).toEqual([
      "http://cdn.example/site.css",
      "http://cdn.example/favicon.ico",
      "http://cdn.example/hero.jpg",
    ]);
  });

  it("finds src, srcset and inline-style url() and ignores links and secure references", () => {
    const html = `
      <img src="http://a.example/1.png">
      <img srcset="https://a.example/2.png 1x, http://a.example/3.png 2x">
      <script src="//a.example/protocol-relative.js"></script>
      <div style="background-image: url(http://a.example/4.png)"></div>
      <link rel="canonical" href="http://a.example/not-a-subresource">
      <link rel="apple-touch-icon-precomposed" href="http://a.example/5.png">
      <a href="http://a.example/a-link">link</a>
      <img src="https://a.example/secure.png">`;
    expect(insecureSubresources(html)).toEqual([
      "http://a.example/1.png",
      "http://a.example/5.png",
      "http://a.example/3.png",
      "http://a.example/4.png",
    ]);
  });
});

describe("(g) HSTS", () => {
  it("is recorded from the origin root even when the spec declares no public homepage", async () => {
    const report = await run({
      spec: siteSpec({
        aliases: [APEX],
        pages: [
          { path: "/", indexable: false, protected: true },
          { path: "/about/", indexable: true },
        ],
      }),
    });
    expect(report.hsts).toEqual({ present: true, value: HSTS });
  });

  it("absent HSTS is recorded and reported as informational", async () => {
    const site = { ...transportSite(), [`${ORIGIN}/`]: { body: page("/") } };
    const report = await run({ site });
    expect(report.hsts).toEqual({ present: false });
    expect(byCheck(report.findings, TRANSPORT_CHECK_IDS.hsts)).toMatchObject([
      { status: "info", severity: "info", url: `${ORIGIN}/` },
    ]);
    expect(report.status).toBe("pass");
  });
});

describe("job and notification path", () => {
  it("routes findings through the existing alert with the worst severity", async () => {
    const leaf = pki.issue(caOne, [CANONICAL, APEX], days(-1), days(20));
    const report = await run({ certs: { [CANONICAL]: leaf, [APEX]: goodLeaf } });
    await notifyTransportReport("site.example", report);
    expect(sendAlert).toHaveBeenCalledTimes(1);
    const alert = sendAlert.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(alert).toMatchObject({ severity: "warning", module: "web-vitals" });
    expect(String(alert.message)).toContain(TRANSPORT_CHECK_IDS.certificateExpiry);
    expect(String(alert.message)).toContain(`${ORIGIN}/`);
  });

  it("stays silent on a clean report", async () => {
    await notifyTransportReport("site.example", await run());
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("does not run for a client without a valid site spec", async () => {
    expect(await runTransportVerification({ targetKeywords: [] })).toBeNull();
  });

  it("runs from the client's stored spec", async () => {
    const { port, server } = await sniServer({ [CANONICAL]: goodLeaf, [APEX]: goodLeaf });
    servers.push(server);
    const report = await runTransportVerification(clientConfig({ aliases: [APEX] }), {
      fetchImpl: fakeFetch(transportSite()),
      lookup: loopbackLookup,
      allowLoopback: true,
      tlsPort: port,
      trustedCa: [caOne.cert],
    });
    expect(report?.status).toBe("pass");
  });
});
