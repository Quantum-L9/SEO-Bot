/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Regression matrix for the post-deploy discoverability verifier (campaign 10,
 * lane 2), run against the vendored Website-Bot check contract. Each case
 * injects exactly one defect into an otherwise discoverable fixture site and
 * proves the verifier rejects it under the contract's check id. HTTP is a
 * recorded-fixture double: no network, no DNS.
 */

import { describe, expect, it } from "vitest";
import type { SiteSpec } from "../../../src/modules/web-vitals/discoverability-site-spec.js";
import {
  type DiscoverabilityFinding,
  verifyDiscoverability,
} from "../../../src/modules/web-vitals/discoverability-verifier.js";
import {
  fakeFetch,
  goodSite,
  ORGANIZATION,
  ORIGIN,
  page,
  publicLookup,
  type RecordedRequest,
  type SiteMap,
  sitemap,
  siteSpec,
  vendoredContract,
  WEBSITE,
} from "./fake-site.js";

const contract = vendoredContract();

async function verify(site: SiteMap, spec: SiteSpec = siteSpec()) {
  return verifyDiscoverability(contract, spec, {
    lookup: publicLookup,
    fetchImpl: fakeFetch(site),
  });
}

function failed(findings: DiscoverabilityFinding[], checkId: string, detail?: string) {
  return findings.some(
    (f) => f.checkId === checkId && f.status === "fail" && (!detail || f.detail.includes(detail)),
  );
}

function details(findings: DiscoverabilityFinding[], checkId: string) {
  return findings.filter((f) => f.checkId === checkId).map((f) => f.detail);
}

describe("discoverability verifier — baseline", () => {
  it("passes a fully discoverable site with no findings", async () => {
    const report = await verify(goodSite());
    expect(report.findings).toEqual([]);
    expect(report.status).toBe("pass");
    expect(report.contractVersion).toBe("1.1.0");
    expect(report.indexableUrls).toEqual([`${ORIGIN}/`, `${ORIGIN}/about/`]);
    expect(report.sitemapFiles).toEqual([`${ORIGIN}/sitemap.xml`]);
  });

  it("requests anonymously and does not follow redirects for pages", async () => {
    const requests: RecordedRequest[] = [];
    await verifyDiscoverability(contract, siteSpec(), {
      lookup: publicLookup,
      fetchImpl: fakeFetch(goodSite(), requests),
    });
    expect(requests.length).toBeGreaterThan(0);
    for (const { url, init } of requests) {
      expect(init?.credentials).toBe("omit");
      const headers = new Headers(init?.headers);
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("cookie")).toBe(false);
      if (url === `${ORIGIN}/` || url === `${ORIGIN}/about/`) expect(init?.redirect).toBe("manual");
    }
  });
});

describe("discoverability verifier — rejects each regression class", () => {
  it("missing robots.txt → robots.present", async () => {
    const site = goodSite();
    delete site[`${ORIGIN}/robots.txt`];
    const report = await verify(site);
    expect(failed(report.findings, "robots.present")).toBe(true);
    expect(report.status).toBe("fail");
  });

  it("missing sitemap → sitemap.present", async () => {
    const site = goodSite();
    delete site[`${ORIGIN}/sitemap.xml`];
    expect(failed((await verify(site)).findings, "sitemap.present")).toBe(true);
  });

  it("robots.txt naming no sitemap → robots.names_sitemap, sitemap checks NOT_RUN", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = { body: "User-agent: *\nAllow: /\n" };
    const { findings } = await verify(site);
    expect(failed(findings, "robots.names_sitemap")).toBe(true);
    expect(findings.filter((f) => f.status === "not_run").map((f) => f.checkId)).toEqual([
      "sitemap.present",
      "sitemap.urls_on_origin",
      "sitemap.exact_indexable_set",
    ]);
  });

  it("wrong domain in the sitemap and in the robots Sitemap line", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = {
      body: `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\nSitemap: https://other.example/s.xml\n`,
    };
    site[`${ORIGIN}/sitemap.xml`] = {
      body: sitemap(["/", "/about/"]).replace(
        "</urlset>",
        "<url><loc>https://preview.vercel.app/</loc></url></urlset>",
      ),
    };
    const { findings } = await verify(site);
    expect(failed(findings, "robots.names_sitemap", "https://other.example/s.xml")).toBe(true);
    expect(failed(findings, "sitemap.urls_on_origin", "https://preview.vercel.app/")).toBe(true);
    expect(failed(findings, "sitemap.exact_indexable_set", "not a declared indexable")).toBe(true);
  });

  it("Disallow: / for all crawlers → robots.allows_crawlers", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = {
      body: `User-agent: *\nDisallow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    };
    const { findings } = await verify(site);
    expect(failed(findings, "robots.allows_crawlers", "* is disallowed from /")).toBe(true);
  });

  it("a blocked AI crawler → robots.allows_crawlers, unless the site spec declares it", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = {
      body: `User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    };
    expect(details((await verify(site)).findings, "robots.allows_crawlers")).toEqual([
      "GPTBot is disallowed from /, /about/",
    ]);
    const declared = await verify(site, siteSpec({ blocked_crawlers: ["GPTBot"] }));
    expect(declared.findings).toEqual([]);
  });

  it("a crawler blocked only from an indexable page path → robots.allows_crawlers", async () => {
    const site = goodSite();
    site[`${ORIGIN}/robots.txt`] = {
      body: `User-agent: *\nAllow: /\n\nUser-agent: PerplexityBot\nAllow: /\nDisallow: /about/\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    };
    expect(details((await verify(site)).findings, "robots.allows_crawlers")).toEqual([
      "PerplexityBot is disallowed from /about/",
    ]);
  });

  it("accidental noindex in meta → page.indexing_directives", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about/`] = {
      body: page("/about/", { head: '<meta name="robots" content="noindex, follow">' }),
    };
    const { findings } = await verify(site);
    expect(failed(findings, "page.indexing_directives", "noindex in meta robots")).toBe(true);
    expect(failed(findings, "page.indexing_directives", "disagree")).toBe(true);
  });

  it("accidental noindex in the X-Robots-Tag header → page.indexing_directives", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about/`] = { body: page("/about/"), headers: { "x-robots-tag": "noindex" } };
    const { findings } = await verify(site);
    expect(failed(findings, "page.indexing_directives", "noindex in X-Robots-Tag")).toBe(true);
  });

  it("declared non-indexable public page without noindex → page.indexing_directives", async () => {
    const spec = siteSpec({
      pages: [
        { path: "/", indexable: true },
        { path: "/about/", indexable: true },
        { path: "/thank-you/", indexable: false },
      ],
    });
    const site = goodSite();
    site[`${ORIGIN}/thank-you/`] = { body: page("/thank-you/") };
    const { findings } = await verify(site, spec);
    expect(failed(findings, "noindex.respected", "carries no noindex")).toBe(true);
    site[`${ORIGIN}/thank-you/`] = {
      body: page("/thank-you/", { head: '<meta name="robots" content="noindex">' }),
      headers: { "x-robots-tag": "noindex" },
    };
    expect((await verify(site, spec)).findings).toEqual([]);
  });

  const canonicalCases: Array<[string, string[], string]> = [
    ["relative", ["/about/"], "is not an absolute URL"],
    ["cross-origin", ["https://other.example/about/"], "is not on"],
    ["not self-referencing", [`${ORIGIN}/`], "is not this page"],
    ["more than one", [`${ORIGIN}/about/`, `${ORIGIN}/about`], "2 canonical links"],
    ["missing", [], "0 canonical links"],
    ["malformed", ["https://[invalid"], "is not an absolute URL"],
  ];
  for (const [name, canonical, detail] of canonicalCases) {
    it(`${name} canonical → page.canonical, and verification continues`, async () => {
      const site = goodSite();
      site[`${ORIGIN}/about/`] = { body: page("/about/", { canonical }) };
      const report = await verify(site);
      expect(failed(report.findings, "page.canonical", detail)).toBe(true);
      expect(report.pagesChecked).toBe(2);
    });
  }

  it("incomplete sitemap → sitemap.exact_indexable_set", async () => {
    const site = goodSite();
    site[`${ORIGIN}/sitemap.xml`] = { body: sitemap(["/"]) };
    expect((await verify(site)).findings).toEqual([
      expect.objectContaining({
        checkId: "sitemap.exact_indexable_set",
        url: `${ORIGIN}/about/`,
        status: "fail",
      }),
    ]);
  });

  it("JavaScript-only content → page.no_js_content", async () => {
    const site = goodSite();
    site[`${ORIGIN}/`] = {
      body: page("/", {
        body: '<div id="root"></div><script>window.render("client-side copy and links")</script>',
      }),
    };
    const found = details((await verify(site)).findings, "page.no_js_content");
    expect(found).toHaveLength(3);
    expect(found[0]).toBe("no non-empty h1 without JavaScript");
  });

  it("invalid JSON-LD → jsonld.valid", async () => {
    const site = goodSite();
    site[`${ORIGIN}/`] = {
      body: page("/", { jsonLd: ['{"@context": "https://schema.org", "@type": '] }),
    };
    const { findings } = await verify(site);
    expect(failed(findings, "jsonld.valid")).toBe(true);
    expect(failed(findings, "jsonld.required_types", "no Organization node")).toBe(true);
  });

  it("missing WebSite node → jsonld.required_types", async () => {
    const site = goodSite();
    const orgOnly = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "ProfessionalService",
      ...ORGANIZATION,
    });
    site[`${ORIGIN}/`] = { body: page("/", { jsonLd: [orgOnly] }) };
    expect(details((await verify(site)).findings, "jsonld.required_types")).toEqual([
      "no WebSite node",
    ]);
  });

  it("a JSON-LD fact the site spec does not declare or contradicts → jsonld.facts", async () => {
    const site = goodSite();
    const extra = JSON.stringify({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Organization",
          ...ORGANIZATION,
          telephone: "+1 555 0100",
          email: "old@site.example",
        },
        { "@type": "WebSite", ...WEBSITE },
      ],
    });
    site[`${ORIGIN}/about/`] = { body: page("/about/", { jsonLd: [extra] }) };
    const { findings } = await verify(site);
    expect(failed(findings, "jsonld.facts", "organization.telephone is not declared")).toBe(true);
    expect(failed(findings, "jsonld.facts", 'organization.email is "old@site.example"')).toBe(true);
    expect(failed(findings, "jsonld.facts", "organization.email differs across pages")).toBe(true);
  });

  it("login wall on a public page → page.no_login_wall", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about/`] = {
      body: page("/about/", {
        body: '<h1>Sign in</h1><form><input type="password"></form><a href="/">x</a>',
      }),
      headers: { "www-authenticate": 'Basic realm="staging"' },
    };
    expect(details((await verify(site)).findings, "page.no_login_wall")).toEqual([
      'WWW-Authenticate: Basic realm="staging"',
      "HTML has a password field",
    ]);
  });

  it("login wall by redirect to SSO → page.public_200, dependent checks NOT_RUN", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about/`] = {
      status: 302,
      body: "",
      headers: { location: "https://vercel.com/sso?next=%2Fabout%2F" },
    };
    const { findings } = await verify(site);
    expect(failed(findings, "page.public_200", "302 → https://vercel.com/sso")).toBe(true);
    const notRun = findings.filter((f) => f.status === "not_run" && f.url === `${ORIGIN}/about/`);
    expect(notRun).toHaveLength(7);
  });

  it("canonical origin that serves different content → page.canonical evidence", async () => {
    const site = goodSite();
    site[`${ORIGIN}/about/`] = {
      body: page("/about/", { canonical: ["https://legacy.example/about/"] }),
    };
    site["https://legacy.example/about/"] = { body: "<title>Legacy</title><h1>Old site</h1>" };
    const { findings } = await verify(site, siteSpec({ aliases: ["legacy.example"] }));
    const evidence = findings.find((f) =>
      f.detail.startsWith("canonical origin serves different content"),
    );
    expect(evidence?.checkId).toBe("page.canonical");
    expect(evidence?.detail).toContain('"Legacy" / "Old site"');
  });
});

describe("discoverability verifier — private and non-indexable routes", () => {
  const spec = siteSpec({
    pages: [
      { path: "/", indexable: true },
      { path: "/about/", indexable: true },
      { path: "/account/", indexable: false, protected: true },
      { path: "/thank-you/", indexable: false },
    ],
  });
  const NOINDEX_THANKS = {
    body: page("/thank-you/", { head: '<meta name="robots" content="noindex">' }),
    headers: { "x-robots-tag": "noindex" },
  };

  function site(account: SiteMap[string]): SiteMap {
    return {
      ...goodSite(),
      [`${ORIGIN}/account/`]: account,
      [`${ORIGIN}/thank-you/`]: NOINDEX_THANKS,
    };
  }

  it("private page answering 200 WITH noindex fails: noindex is not access protection", async () => {
    const { findings } = await verify(
      site({ body: page("/account/"), headers: { "x-robots-tag": "noindex" } }),
      spec,
    );
    expect(details(findings, "protected.access_denied")).toEqual([
      "anonymous request answered 200, not one of 401/403/404/410 or a redirect away; noindex is not access protection",
    ]);
  });

  it("private page answering 200 without noindex fails", async () => {
    const { findings } = await verify(site({ body: page("/account/") }), spec);
    expect(failed(findings, "protected.access_denied", "answered 200")).toBe(true);
  });

  for (const status of [401, 403, 404, 410]) {
    it(`private page answering ${status} passes`, async () => {
      expect((await verify(site({ status, body: "" }), spec)).findings).toEqual([]);
    });
  }

  it("private page redirecting to a login page passes; redirecting to itself fails", async () => {
    const away = site({
      status: 302,
      body: "",
      headers: { location: "/login?next=%2Faccount%2F" },
    });
    expect((await verify(away, spec)).findings).toEqual([]);
    const loop = site({ status: 302, body: "", headers: { location: `${ORIGIN}/account/` } });
    expect(
      failed((await verify(loop, spec)).findings, "protected.access_denied", "answered 302"),
    ).toBe(true);
  });

  it("private page listed in the sitemap fails even when it answers 401", async () => {
    const listed = site({ status: 401, body: "" });
    listed[`${ORIGIN}/sitemap.xml`] = { body: sitemap(["/", "/about/", "/account/"]) };
    const { findings } = await verify(listed, spec);
    expect(failed(findings, "protected.not_listed", "listed in the sitemap")).toBe(true);
  });

  it("public non-indexable page answering 200 with noindex passes", async () => {
    expect((await verify(site({ status: 404, body: "" }), spec)).findings).toEqual([]);
  });

  it("public non-indexable page fails when it is listed in the sitemap", async () => {
    const listed = site({ status: 404, body: "" });
    listed[`${ORIGIN}/sitemap.xml`] = { body: sitemap(["/", "/about/", "/thank-you/"]) };
    const { findings } = await verify(listed, spec);
    expect(failed(findings, "sitemap.exact_indexable_set", "not a declared indexable")).toBe(true);
    expect(failed(findings, "noindex.respected", "listed in the sitemap")).toBe(true);
    expect(findings.every((f) => f.url === `${ORIGIN}/thank-you/`)).toBe(true);
  });

  it("requests a private page once, anonymously, without following its redirect", async () => {
    const requests: RecordedRequest[] = [];
    await verifyDiscoverability(contract, spec, {
      lookup: publicLookup,
      fetchImpl: fakeFetch(
        site({ status: 302, body: "", headers: { location: "/login" } }),
        requests,
      ),
    });
    const account = requests.filter((r) => r.url === `${ORIGIN}/account/`);
    expect(account).toHaveLength(1);
    expect(account[0]?.init?.redirect).toBe("manual");
    expect(account[0]?.init?.credentials).toBe("omit");
    expect(requests.some((r) => r.url.endsWith("/login"))).toBe(false);
  });
});

describe("discoverability verifier — contract evolution", () => {
  it("refuses a contract check it can neither run nor map, by name — never a pass, never a silent NOT_RUN", async () => {
    // Contract 1.2.0 adoption: an unknown id used to be a NOT_RUN finding,
    // which fails every client the moment a contract adds one. It now fails
    // closed by name (DISCOVERABILITY_CONTRACT_UNMAPPED_CHECK).
    const first = contract.checks[0];
    if (!first) throw new Error("vendored contract has no checks");
    const extended = { ...contract, checks: [...contract.checks, { ...first, id: "page.future" }] };
    await expect(
      verifyDiscoverability(extended, siteSpec(), {
        lookup: publicLookup,
        fetchImpl: fakeFetch(goodSite()),
      }),
    ).rejects.toMatchObject({
      code: "DISCOVERABILITY_CONTRACT_UNMAPPED_CHECK",
      checkIds: ["page.future"],
    });
  });
});
