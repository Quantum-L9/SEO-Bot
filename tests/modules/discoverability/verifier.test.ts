/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Regression matrix for the post-deploy discoverability verifier (campaign 10,
 * lane 2). Each case injects exactly one defect into an otherwise discoverable
 * fixture site and proves the verifier rejects it with the contract's rule id.
 * HTTP is a recorded-fixture double: no network, no DNS.
 */

import { describe, expect, it } from "vitest";
import {
  type DiscoverabilityFinding,
  verifyDiscoverability,
} from "../../../src/modules/web-vitals/discoverability-verifier.js";
import {
  assumedContract,
  fakeFetch,
  goodSite,
  ORIGIN,
  page,
  type RecordedRequest,
  SITE,
  type SiteMap,
  sitemap,
} from "./fake-site.js";

const contract = assumedContract();

async function verify(site: SiteMap, declaration = SITE) {
  return verifyDiscoverability(contract, declaration, { fetchImpl: fakeFetch(site) });
}

function has(findings: DiscoverabilityFinding[], ruleId: string, check: string) {
  return findings.some((f) => f.ruleId === ruleId && f.check === check);
}

describe("discoverability verifier — baseline", () => {
  it("passes a fully discoverable site with no findings", async () => {
    const report = await verify(goodSite());
    expect(report.findings).toEqual([]);
    expect(report.status).toBe("pass");
    expect(report.indexableUrls).toEqual([`${ORIGIN}/`, `${ORIGIN}/about`]);
    expect(report.sitemapUrl).toBe(`${ORIGIN}/sitemap.xml`);
  });

  it("requests anonymously: no credentials, cookie or Authorization header", async () => {
    const requests: RecordedRequest[] = [];
    await verifyDiscoverability(contract, SITE, { fetchImpl: fakeFetch(goodSite(), requests) });
    expect(requests.length).toBeGreaterThan(0);
    for (const { init } of requests) {
      expect(init?.credentials).toBe("omit");
      const headers = new Headers(init?.headers);
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("cookie")).toBe(false);
    }
  });
});

describe("discoverability verifier — rejects each defect", () => {
  it("missing robots.txt", async () => {
    const site = goodSite();
    delete site[`${ORIGIN}/robots.txt`];
    const report = await verify(site);
    expect(has(report.findings, "DISC-ROBOTS", "missing")).toBe(true);
    expect(report.status).toBe("fail");
  });

  it("missing sitemap", async () => {
    const site = goodSite();
    delete site[`${ORIGIN}/sitemap.xml`];
    expect(has((await verify(site)).findings, "DISC-SITEMAP", "missing")).toBe(true);
  });

  it("robots.txt that names no sitemap", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = { body: "User-agent: *\nAllow: /\n" };
    expect(has((await verify(site)).findings, "DISC-ROBOTS", "no_sitemap_directive")).toBe(true);
  });

  it("wrong domain in the canonical", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = {
      body: page("/about", { canonical: ["https://other.example/about"] }),
    };
    expect(has((await verify(site)).findings, "DISC-CANONICAL", "cross_origin")).toBe(true);
  });

  it("wrong domain in the sitemap and in the robots Sitemap line", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = {
      body: `User-agent: *\nAllow: /\nSitemap: https://other.example/sitemap.xml\n`,
    };
    site[`${ORIGIN}/sitemap.xml`] = { body: sitemap(["/", "/about"], "https://other.example") };
    const { findings } = await verify(site);
    expect(has(findings, "DISC-ROBOTS", "sitemap_wrong_domain")).toBe(true);
    expect(has(findings, "DISC-SITEMAP", "wrong_domain")).toBe(true);
  });

  it("blocked crawler: Disallow: /", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = {
      body: `User-agent: *\nDisallow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    };
    const { findings } = await verify(site);
    expect(findings.filter((f) => f.check === "crawler_blocked").map((f) => f.evidence)).toContain(
      "user-agent * is disallowed from /",
    );
  });

  it("public page blocked by a path rule while / stays allowed", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = {
      body: `User-agent: *\nAllow: /\n\nUser-agent: PerplexityBot\nDisallow: /about\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    };
    const report = await verify(site);
    const blocked = report.findings.filter((f) => f.check === "page_blocked");
    expect(blocked.map((f) => [f.ruleId, f.url, f.evidence])).toEqual([
      ["DISC-ROBOTS", `${ORIGIN}/about`, "user-agent PerplexityBot is disallowed from /about"],
    ]);
    expect(report.indexableUrls).toEqual([`${ORIGIN}/`]);
    expect(report.status).toBe("fail");
  });

  it("blocked AI crawler", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = {
      body: `User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    };
    const blocked = (await verify(site)).findings.filter((f) => f.check === "crawler_blocked");
    expect(blocked.map((f) => f.evidence)).toEqual(["user-agent GPTBot is disallowed from /"]);
  });

  it("accidental noindex in meta robots", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = {
      body: page("/about", { head: '<meta name="robots" content="noindex, follow">' }),
    };
    const { findings } = await verify(site);
    expect(has(findings, "DISC-DIRECTIVES", "meta_noindex")).toBe(true);
    expect(has(findings, "DISC-SITEMAP", "lists_non_indexable")).toBe(true);
  });

  it("accidental noindex in the X-Robots-Tag header, disagreeing with meta", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = {
      body: page("/about", { head: '<meta name="robots" content="index, follow">' }),
      headers: { "x-robots-tag": "noindex" },
    };
    const { findings } = await verify(site);
    expect(has(findings, "DISC-DIRECTIVES", "header_noindex")).toBe(true);
    expect(has(findings, "DISC-DIRECTIVES", "disagree")).toBe(true);
  });

  it("relative canonical", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = { body: page("/about", { canonical: ["/about"] }) };
    expect(has((await verify(site)).findings, "DISC-CANONICAL", "relative")).toBe(true);
  });

  it("canonical that is not self-referencing", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = { body: page("/about", { canonical: [`${ORIGIN}/`] }) };
    expect(has((await verify(site)).findings, "DISC-CANONICAL", "not_self_referencing")).toBe(true);
  });

  it("more than one canonical", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = {
      body: page("/about", { canonical: [`${ORIGIN}/about`, `${ORIGIN}/about/`] }),
    };
    expect(has((await verify(site)).findings, "DISC-CANONICAL", "multiple")).toBe(true);
  });

  it("malformed canonical is a finding, and verification continues", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = { body: page("/about", { canonical: ["https://[invalid"] }) };
    const report = await verify(site);
    expect(has(report.findings, "DISC-CANONICAL", "malformed")).toBe(true);
    expect(report.pagesChecked).toBe(2);
  });

  it("missing canonical", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = { body: page("/about", { canonical: [] }) };
    expect(has((await verify(site)).findings, "DISC-CANONICAL", "missing")).toBe(true);
  });

  it("incomplete sitemap", async () => {
    const site = goodSite();
    site[`${ORIGIN}/sitemap.xml`] = { body: sitemap(["/"]) };
    const { findings } = await verify(site);
    expect(findings.find((f) => f.check === "incomplete")?.evidence).toContain(`${ORIGIN}/about`);
  });

  it("JavaScript-only content", async () => {
    const site = goodSite();
    site[`${ORIGIN}/`] = {
      body: page("/", {
        body: '<div id="root"></div><script>window.render("a lot of client-side copy")</script>',
      }),
    };
    expect(has((await verify(site)).findings, "DISC-NOJS", "insufficient_text")).toBe(true);
  });

  it("invalid JSON-LD", async () => {
    const site = goodSite();
    site[`${ORIGIN}/`] = {
      body: page("/", { jsonLd: ['{"@context": "https://schema.org", "@type": '] }),
    };
    expect(has((await verify(site)).findings, "DISC-JSONLD", "invalid_json")).toBe(true);
  });

  it("JSON-LD whose @context only contains schema.org in another host's URL", async () => {
    const site = goodSite();
    const ld = JSON.stringify({
      "@context": "https://evil.example/schema.org",
      "@type": "WebPage",
    });
    site[`${ORIGIN}/`] = { body: page("/", { jsonLd: [ld] }) };
    expect(has((await verify(site)).findings, "DISC-JSONLD", "no_schema_context")).toBe(true);
  });

  it("JSON-LD inconsistent with the page origin", async () => {
    const site = goodSite();
    const ld = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Organization",
      url: "https://old.example/",
    });
    site[`${ORIGIN}/`] = { body: page("/", { jsonLd: [ld] }) };
    expect(has((await verify(site)).findings, "DISC-JSONLD", "inconsistent_url")).toBe(true);
  });

  it("login wall on a public page (contract marker)", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = {
      body: page("/about", { body: "<h1>Log in to Vercel</h1><p>Continue with SSO</p>" }),
    };
    expect(has((await verify(site)).findings, "DISC-ANON", "login_wall")).toBe(true);
  });

  it("login wall by redirect to a sign-in page", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = {
      body: "<form></form>",
      finalUrl: "https://vercel.com/login?next=%2Fabout",
    };
    expect(has((await verify(site)).findings, "DISC-ANON", "redirected")).toBe(true);
  });

  it("public page answering 401", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = { status: 401, body: "unauthorized" };
    expect(has((await verify(site)).findings, "DISC-ANON", "status")).toBe(true);
  });

  it("canonical origin that serves different content", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about`] = {
      body: page("/about", { canonical: ["https://legacy.example/about"] }),
    };
    site["https://legacy.example/about"] = { body: "<title>Legacy</title><h1>Old site</h1>" };
    const { findings } = await verify(site);
    const mismatch = findings.find((f) => f.check === "different_content");
    expect(mismatch?.ruleId).toBe("DISC-CANON-ORIGIN");
    expect(mismatch?.evidence).toContain('"Legacy"');
  });
});

describe("discoverability verifier — private and non-indexable routes", () => {
  const declared = { ...SITE, privatePaths: ["/admin"], noindexPaths: ["/thank-you"] };

  it("accepts a private route that refuses anonymous access and a noindexed route", async () => {
    const site = goodSite();
    site[`${ORIGIN}/admin`] = { status: 401, body: "unauthorized" };
    site[`${ORIGIN}/thank-you`] = {
      body: page("/thank-you"),
      headers: { "x-robots-tag": "noindex" },
    };
    const report = await verify(site, declared);
    expect(report.findings).toEqual([]);
  });

  it("rejects a private route listed in the sitemap and served publicly without noindex", async () => {
    const site = goodSite();
    site[`${ORIGIN}/sitemap.xml`] = { body: sitemap(["/", "/about", "/admin"]) };
    site[`${ORIGIN}/admin`] = { body: page("/admin") };
    site[`${ORIGIN}/thank-you`] = { body: page("/thank-you") };
    const { findings } = await verify(site, declared);
    expect(has(findings, "DISC-PRIVATE", "listed_in_sitemap")).toBe(true);
    expect(findings.filter((f) => f.check === "publicly_indexable").map((f) => f.url)).toEqual([
      `${ORIGIN}/admin`,
      `${ORIGIN}/thank-you`,
    ]);
  });

  it("never crawls a private route as a public page", async () => {
    const requests: RecordedRequest[] = [];
    const site = goodSite();
    site[`${ORIGIN}/admin`] = { status: 302, body: "", finalUrl: `${ORIGIN}/login` };
    await verifyDiscoverability(contract, declared, { fetchImpl: fakeFetch(site, requests) });
    expect(requests.filter((r) => r.url === `${ORIGIN}/admin`)).toHaveLength(1);
  });
});
