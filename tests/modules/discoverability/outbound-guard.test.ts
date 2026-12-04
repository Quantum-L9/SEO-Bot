/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Outbound guard (server-side request forgery). Unit cases for the address and
 * scheme rules, then the verifier end to end: every refused destination ends
 * in a finding, and no refused request reaches fetch.
 */

import { describe, expect, it } from "vitest";
import { verifyDiscoverability } from "../../../src/modules/web-vitals/discoverability-verifier.js";
import {
  assertOutboundAllowed,
  guardedFetch,
  hostSet,
  isForbiddenAddress,
  MAX_REDIRECT_HOPS,
  OutboundBlockedError,
} from "../../../src/services/outbound-guard.js";
import {
  fakeFetch,
  goodSite,
  ORIGIN,
  page,
  publicLookup,
  type RecordedRequest,
  type SiteMap,
  siteSpec,
  vendoredContract,
} from "./fake-site.js";

const contract = vendoredContract();
const SITE_HOST = new URL(ORIGIN).hostname;

describe("outbound guard — address and scheme rules (ported from Website-Bot UrlPolicy.ts)", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "::ffff:10.0.0.1",
    // Judged on the parsed address, not its spelling.
    "0:0:0:0:0:0:0:1",
    "::0001",
    "fe90::1",
    "febf:ffff::1",
    "fec0::1",
    "ff02::1",
    "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:7f00:1",
    "::127.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "fe80::1%eth0",
  ])("forbids %s", (address) => {
    expect(isForbiddenAddress(address)).toBe(true);
  });

  it.each([
    "93.184.216.34",
    "172.32.0.1",
    "100.128.0.1",
    "2606:4700::1111",
    "fec0.example",
    "::ffff:5db8:d822",
    "64:ff9b::5db8:d822",
  ])("allows %s", (address) => {
    expect(isForbiddenAddress(address)).toBe(false);
  });

  const policy = { allowedHosts: hostSet([SITE_HOST]), lookup: publicLookup };

  it("refuses http, an undeclared host, a metadata hostname and a forbidden IP literal", async () => {
    for (const url of [
      `http://${SITE_HOST}/`,
      "https://elsewhere.example/",
      "https://metadata.google.internal/",
      "https://169.254.169.254/latest/meta-data/",
    ]) {
      await expect(assertOutboundAllowed(url, policy)).rejects.toBeInstanceOf(OutboundBlockedError);
    }
  });

  it("refuses a hostname when ANY resolved address is forbidden", async () => {
    const mixed = async () => [{ address: "93.184.216.34" }, { address: "10.0.0.7" }];
    await expect(assertOutboundAllowed(`${ORIGIN}/`, { ...policy, lookup: mixed })).rejects.toThrow(
      /10\.0\.0\.7 is forbidden/,
    );
  });

  it("refuses when the hostname does not resolve", async () => {
    const nxdomain = async () => {
      throw new Error("ENOTFOUND");
    };
    await expect(
      assertOutboundAllowed(`${ORIGIN}/`, { ...policy, lookup: nxdomain }),
    ).rejects.toThrow(/could not resolve/);
  });

  it("never lets fetch follow a redirect itself, and validates each hop", async () => {
    const requests: RecordedRequest[] = [];
    const site: SiteMap = {
      [`${ORIGIN}/a`]: { status: 301, headers: { location: "/b" } },
      [`${ORIGIN}/b`]: { body: "ok" },
    };
    const res = await guardedFetch(
      `${ORIGIN}/a`,
      { redirect: "follow" },
      {
        ...policy,
        fetchImpl: fakeFetch(site, requests),
      },
    );
    expect(await res.text()).toBe("ok");
    expect(requests.map((r) => [r.url, r.init?.redirect])).toEqual([
      [`${ORIGIN}/a`, "manual"],
      [`${ORIGIN}/b`, "manual"],
    ]);
  });

  it(`stops after ${MAX_REDIRECT_HOPS} redirects`, async () => {
    const site: SiteMap = {};
    for (let i = 0; i <= MAX_REDIRECT_HOPS + 1; i++) {
      site[`${ORIGIN}/r${i}`] = { status: 302, headers: { location: `/r${i + 1}` } };
    }
    const requests: RecordedRequest[] = [];
    await expect(
      guardedFetch(
        `${ORIGIN}/r0`,
        { redirect: "follow" },
        { ...policy, fetchImpl: fakeFetch(site, requests) },
      ),
    ).rejects.toThrow(`more than ${MAX_REDIRECT_HOPS} redirects`);
    expect(requests).toHaveLength(MAX_REDIRECT_HOPS + 1);
  });

  it("allows loopback only when a test opts in", async () => {
    const loopback = { allowedHosts: hostSet(["127.0.0.1"]) };
    await expect(assertOutboundAllowed("http://127.0.0.1:8080/", loopback)).rejects.toThrow();
    await expect(
      assertOutboundAllowed("http://127.0.0.1:8080/", { ...loopback, allowLoopback: true }),
    ).resolves.toBeInstanceOf(URL);
  });
});

describe("verifier through the guard — refused destinations fail closed with a finding", () => {
  async function run(site: SiteMap, lookup = publicLookup, spec = siteSpec()) {
    const requests: RecordedRequest[] = [];
    const report = await verifyDiscoverability(contract, spec, {
      lookup,
      fetchImpl: fakeFetch(site, requests),
    });
    return { report, requests };
  }

  const redirectTargets: Array<[string, string]> = [
    ["the cloud metadata address", "http://169.254.169.254/latest/meta-data/"],
    ["a private 10.x address", "https://10.0.0.5/robots.txt"],
    ["an undeclared host", "https://attacker.example/robots.txt"],
  ];
  for (const [name, target] of redirectTargets) {
    it(`robots.txt redirecting to ${name} is refused and reported`, async () => {
      const site = goodSite();
      site[`${ORIGIN}/robots.txt`] = { status: 302, headers: { location: target } };
      const { report, requests } = await run(site);
      const finding = report.findings.find((f) => f.checkId === "robots.present");
      expect(finding?.status).toBe("fail");
      expect(finding?.detail).toContain("blocked");
      expect(requests.some((r) => r.url === target)).toBe(false);
      expect(report.status).toBe("fail");
    });
  }

  it("a production hostname resolving to a private address is never fetched", async () => {
    const privateLookup = async () => [{ address: "192.168.0.10" }];
    const { report, requests } = await run(goodSite(), privateLookup);
    expect(requests).toHaveLength(0);
    expect(report.status).toBe("fail");
    expect(report.findings.find((f) => f.checkId === "robots.present")?.detail).toContain(
      "192.168.0.10 is forbidden",
    );
    expect(
      report.findings.filter((f) => f.checkId === "page.public_200").map((f) => f.status),
    ).toEqual(["not_run", "not_run"]);
  });

  it("a canonical pointing at an undeclared host fails page.canonical and is not fetched", async () => {
    const site = goodSite();
    const canonical = "https://undeclared.example/about/";
    site[`${ORIGIN}/about/`] = { body: page("/about/", { canonical: [canonical] }) };
    site[canonical] = { body: "<title>x</title><h1>x</h1>" };
    const { report, requests } = await run(site);
    expect(
      report.findings.some((f) => f.checkId === "page.canonical" && f.detail.includes("is not on")),
    ).toBe(true);
    expect(requests.some((r) => r.url === canonical)).toBe(false);
  });

  it("a sitemap redirect chain longer than the hop limit fails sitemap.present", async () => {
    const site = goodSite();
    for (let i = 0; i <= MAX_REDIRECT_HOPS + 1; i++) {
      const from = i === 0 ? `${ORIGIN}/sitemap.xml` : `${ORIGIN}/s${i}.xml`;
      site[from] = { status: 301, headers: { location: `/s${i + 1}.xml` } };
    }
    const { report } = await run(site);
    const finding = report.findings.find((f) => f.checkId === "sitemap.present");
    expect(finding?.detail).toContain(`more than ${MAX_REDIRECT_HOPS} redirects`);
  });
});
