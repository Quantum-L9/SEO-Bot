/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Campaign 10 independent audit of SEO-Bot PR #210 (head fa9a339).
 * Each test is one finding, written as a failing test against
 * docs/campaign-10/DISCOVERABILITY_LANE2_SPEC.md and the operator acceptance
 * findings. The auditor adds tests only; the builder repairs the cause.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDiscoverabilityContract } from "../../../src/modules/web-vitals/discoverability-contract.js";
import type { SiteSpec } from "../../../src/modules/web-vitals/discoverability-site-spec.js";
import { verifyDiscoverability } from "../../../src/modules/web-vitals/discoverability-verifier.js";
import {
  assertOutboundAllowed,
  hostSet,
  OutboundBlockedError,
} from "../../../src/services/outbound-guard.js";
import {
  contractPath,
  fakeFetch,
  goodSite,
  ORIGIN,
  page,
  publicLookup,
  type SiteMap,
  siteSpec,
  vendoredContract,
} from "./fake-site.js";

const contract = vendoredContract();

async function accessDenied(site: SiteMap, spec: SiteSpec) {
  const report = await verifyDiscoverability(contract, spec, {
    lookup: publicLookup,
    fetchImpl: fakeFetch(site),
  });
  return report.findings.filter((f) => f.checkId === "protected.access_denied");
}

describe("AUDIT-210-1: a private page that redirects to itself is not access-protected", () => {
  // Operator: a private page answering 200 fails, with or without noindex.
  // Spec (contract 1.1.0): a redirect protects only when its target is not the
  // page itself. redirectsAway() treats any URL string other than the exact
  // page URL as "away", so a hop to the same page on a declared alias host, or
  // to its slash-less variant, passes while that target serves the page 200.
  const aliasSpec = siteSpec({
    aliases: ["site.example"],
    pages: [
      { path: "/", indexable: true },
      { path: "/about/", indexable: true },
      { path: "/account/", indexable: false, protected: true },
    ],
  });

  function site(location: string, target: string): SiteMap {
    return {
      ...goodSite(),
      [`${ORIGIN}/account/`]: { status: 301, body: "", headers: { location } },
      [target]: { body: page("/account/"), headers: { "x-robots-tag": "noindex" } },
    };
  }

  it("same page on a declared alias host", async () => {
    const target = "https://site.example/account/";
    const findings = await accessDenied(site(target, target), aliasSpec);
    expect(findings.map((f) => f.status)).toEqual(["fail"]);
  });

  it("same page without its trailing slash", async () => {
    const target = `${ORIGIN}/account`;
    const findings = await accessDenied(site(target, target), aliasSpec);
    expect(findings.map((f) => f.status)).toEqual(["fail"]);
  });
});

const policy = (hosts: string[], address: string) => ({
  allowedHosts: hostSet(hosts),
  lookup: async () => [{ address }],
  fetchImpl: (async () => new Response("ok")) as typeof fetch,
});

describe("AUDIT-210-2: hosts resolving into IPv6 link-local fe80::/10 are refused", () => {
  // Operator: DNS-resolved link-local addresses are refused. fe80::/10 spans
  // fe80:: to febf::; isForbiddenIpv6() matches only the literal "fe80" prefix.
  for (const address of ["fe90::1", "fea0::1", "febf::1"]) {
    it(address, async () => {
      await expect(
        assertOutboundAllowed(`${ORIGIN}/`, policy(["www.site.example"], address)),
      ).rejects.toBeInstanceOf(OutboundBlockedError);
    });
  }
});

describe("AUDIT-210-3: IPv4-mapped forbidden addresses in hex form are refused", () => {
  // Operator: IPv6-mapped IPv4 is refused. ::ffff:a9fe:a9fe is the metadata
  // address 169.254.169.254, ::ffff:7f00:1 is 127.0.0.1, in the hex form the
  // WHATWG URL parser always produces. Only the dotted form is recognised.
  for (const address of ["::ffff:7f00:1", "::ffff:a9fe:a9fe", "::ffff:a00:1"]) {
    it(`resolved ${address}`, async () => {
      await expect(
        assertOutboundAllowed(`${ORIGIN}/`, policy(["www.site.example"], address)),
      ).rejects.toBeInstanceOf(OutboundBlockedError);
    });
  }

  it("literal https://[::ffff:169.254.169.254]/ on a declared alias", async () => {
    const url = "https://[::ffff:169.254.169.254]/latest/meta-data/";
    const host = new URL(url).hostname;
    await expect(
      assertOutboundAllowed(url, policy([host], "93.184.216.34")),
    ).rejects.toBeInstanceOf(OutboundBlockedError);
  });
});

describe("AUDIT-210-4: the contract loader refuses a contract that calls a 2xx answer protected", () => {
  // Operator: a private page answering 200 fails, unconditionally. The runtime
  // contract comes from DISCOVERABILITY_CONTRACT_SOURCE and is not pinned to
  // blob c6a087e; the schema accepts any status 100-599 in protected_statuses,
  // so a contract listing 200 turns an anonymous 200 on a private page into a pass.
  it("protected_statuses containing 200 is refused", () => {
    const raw = JSON.parse(readFileSync(contractPath, "utf8")) as {
      protected_statuses: number[];
    };
    raw.protected_statuses = [...raw.protected_statuses, 200];
    expect(() => parseDiscoverabilityContract(JSON.stringify(raw), contractPath)).toThrow();
  });
});

describe("AUDIT-210-5: the post-deploy verifier is scheduled; the per-client flag is the only switch", () => {
  // CTO ANSWER (operator standard: never depend on an operator remembering).
  // vitals:verify-discoverability ships with its global job enabled, and only
  // clientConfig.discoverability.capabilities.verify turns it on for a client.
  // Submission and the paid monitors keep their disabled / dry-run defaults.
  it("vitals:verify-discoverability is an enabled job definition", async () => {
    const { jobDefinitions } = await import("../../../src/core/scheduler.js");
    const verify = jobDefinitions.find((j) => j.name === "vitals:verify-discoverability");
    expect(verify?.enabled).toBe(true);
  });

  it("the verifier still skips a client whose capability flag is absent", async () => {
    const { capabilityGate } = await import(
      "../../../src/modules/web-vitals/discoverability-job.js"
    );
    const log = { info: () => undefined };
    expect(capabilityGate({ clientId: "c1", clientConfig: {} }, "verify", log)).toBe(false);
    expect(
      capabilityGate(
        { clientId: "c1", clientConfig: { discoverability: { capabilities: { verify: true } } } },
        "verify",
        log,
      ),
    ).toBe(true);
  });
});
