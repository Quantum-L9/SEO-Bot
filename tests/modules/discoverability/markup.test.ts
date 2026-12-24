import { describe, expect, it } from "vitest";
import {
  extractPageSignals,
  parseSitemap,
} from "../../../src/modules/web-vitals/discoverability-parse.js";
import { insecureSubresources } from "../../../src/modules/web-vitals/transport-checks.js";

describe("extractPageSignals", () => {
  it("reads every signal the way a browser would build the page", () => {
    const signals = extractPageSignals(`<!doctype html>
      <title> A &amp; B </title><title>second</title>
      <link REL="Alternate Canonical" href="https://a.example/x"><link rel=canonical>
      <meta name=Robots content="NOINDEX, follow"><meta name=viewport content=w>
      <script type="Application/LD+JSON">{"a":"<b>"}</script>
      <body><h1>Hi <em>there</em></h1><p>one<p>two
      <a href="/p">p</a><a>none</a><a href="">empty</a>
      <!-- not text --><style>p{}</style><template><b>hidden</b></template>
      <script>var x = 1;</script><INPUT TYPE=PASSWORD>`);

    expect(signals).toEqual({
      canonicals: ["https://a.example/x", ""],
      metaRobots: ["noindex, follow"],
      jsonLd: ['{"a":"<b>"}'],
      title: "A & B",
      h1: "Hi there",
      hasPasswordInput: true,
      links: ["/p", ""],
      // An empty address leads nowhere, and "two p" is running copy.
      base: null,
      anchors: [{ href: "/p", region: "contextual" }],
      visibleText: "Hi thereonetwo pnoneempty",
    });
  });

  it("returns empty signals for an empty body", () => {
    expect(extractPageSignals("")).toEqual({
      canonicals: [],
      metaRobots: [],
      jsonLd: [],
      title: "",
      h1: "",
      hasPasswordInput: false,
      links: [],
      base: null,
      anchors: [],
      visibleText: "",
    });
  });
});

describe("parseSitemap", () => {
  it("takes only page locations from a urlset", () => {
    const xml = `<?xml version="1.0"?><urlset xmlns:image="http://i"><url><loc> https://a.example/ </loc>
      <image:image><image:loc>https://a.example/i.png</image:loc><loc>https://a.example/deep</loc></image:image></url>
      <url><loc><![CDATA[https://a.example/?a=1&b=2]]></loc></url><url><loc></loc></url><loc>https://a.example/stray</loc></urlset>`;
    expect(parseSitemap(xml)).toEqual({
      kind: "urlset",
      locs: ["https://a.example/", "https://a.example/?a=1&b=2"],
    });
  });

  it("reads a sitemap index and refuses anything else", () => {
    expect(
      parseSitemap(
        "<sitemapindex><sitemap><loc>https://a.example/s.xml</loc></sitemap></sitemapindex>",
      ),
    ).toEqual({ kind: "sitemapindex", locs: ["https://a.example/s.xml"] });
    expect(parseSitemap("<html><body>not found</body></html>").kind).toBe("invalid");
    expect(parseSitemap("").kind).toBe("invalid");
  });
});

describe("deeply nested documents", () => {
  // With cheerio 1.2.0 a page 60,000 levels deep took about 39 s and then
  // overflowed the stack. This one is 0.5 MB, inside the 2 MB body cap.
  const deep = `<title>t</title>${"<div>".repeat(100_000)}<a href="/x"><img src="http://a.example/i.png">end`;

  it("are read without overflowing the stack or stalling the worker", () => {
    const signals = extractPageSignals(deep);
    expect(signals.visibleText).toBe("end");
    expect(signals.links).toEqual(["/x"]);
    expect(signals.anchors).toEqual([{ href: "/x", region: "related" }]);
    expect(insecureSubresources(deep)).toEqual(["http://a.example/i.png"]);
  }, 5_000);
});
