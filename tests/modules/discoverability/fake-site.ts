/* L9_META
 * layer: test
 * role: module_test_fixture
 * status: active
 */

/**
 * A recorded-fixture HTTP double: a map of absolute URL → response. Unknown URLs
 * answer 404. It records every request so tests can prove no credential was sent.
 * No network, no DNS. Also builds a fully discoverable site under the vendored
 * Website-Bot check contract, which each test then breaks in exactly one way.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseDiscoverabilityContract } from "../../../src/modules/web-vitals/discoverability-contract.js";
import {
  type SiteSpec,
  siteSpecSchema,
} from "../../../src/modules/web-vitals/discoverability-site-spec.js";

export interface FakeResponse {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

export type SiteMap = Record<string, FakeResponse>;

export interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

export function fakeFetch(site: SiteMap, requests: RecordedRequest[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    const entry = site[url];
    return new Response(entry?.body ?? "not found", {
      status: entry ? (entry.status ?? 200) : 404,
      headers: entry?.headers,
    });
  }) as typeof fetch;
}

export const contractPath = fileURLToPath(
  new URL("../../fixtures/discoverability/discoverability_check_contract.json", import.meta.url),
);

export function vendoredContract() {
  return parseDiscoverabilityContract(readFileSync(contractPath, "utf8"), contractPath);
}

export const ORIGIN = "https://www.site.example";

export const ORGANIZATION = {
  name: "Site Example",
  url: `${ORIGIN}/`,
  email: "hello@site.example",
};
export const WEBSITE = { name: "Site Example", url: `${ORIGIN}/` };

export function siteSpec(overrides: Partial<Record<string, unknown>> = {}): SiteSpec {
  return siteSpecSchema.parse({
    schema: "l9.discoverability-site-spec/v1",
    origin: ORIGIN,
    pages: [
      { path: "/", indexable: true },
      { path: "/about/", indexable: true },
    ],
    organization: ORGANIZATION,
    website: WEBSITE,
    blocked_crawlers: [],
    ...overrides,
  });
}

/** The spec as stored in clients.config. */
export function clientConfig(overrides: Partial<Record<string, unknown>> = {}) {
  return { targetKeywords: [], discoverability: { ...siteSpec(overrides) } };
}

const LONG_TEXT =
  "Site Example helps operations teams run reliable services. This paragraph is real server-rendered " +
  "copy that a crawler reads without executing JavaScript, describing the offer, the audience, the " +
  "process and how to get in touch, so the page is substantive on first byte.";

export const DEFAULT_JSONLD = [
  JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "Organization", ...ORGANIZATION },
      { "@type": "WebSite", ...WEBSITE },
    ],
  }),
];

export interface PageOptions {
  title?: string;
  canonical?: string[];
  head?: string;
  body?: string;
  jsonLd?: string[];
}

export function page(path: string, opts: PageOptions = {}): string {
  const canonicals = opts.canonical ?? [`${ORIGIN}${path}`];
  const other = path === "/" ? "/about/" : "/";
  return [
    "<!doctype html><html><head>",
    `<title>${opts.title ?? `Site Example ${path}`}</title>`,
    ...canonicals.map((c) => `<link rel="canonical" href="${c}">`),
    ...(opts.jsonLd ?? DEFAULT_JSONLD).map(
      (j) => `<script type="application/ld+json">${j}</script>`,
    ),
    opts.head ?? "",
    "</head><body>",
    opts.body ?? `<h1>Heading ${path}</h1><p>${LONG_TEXT}</p><a href="${other}">Next</a>`,
    "</body></html>",
  ].join("");
}

export function sitemap(paths: string[], origin = ORIGIN): string {
  const urls = paths.map((p) => `<url><loc>${origin}${p}</loc></url>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
}

export const ROBOTS_OK = `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n`;

/** A fully discoverable two-page site. Tests mutate a copy to inject one defect. */
export function goodSite(): SiteMap {
  return {
    [`${ORIGIN}/robots.txt`]: { body: ROBOTS_OK },
    [`${ORIGIN}/sitemap.xml`]: { body: sitemap(["/", "/about/"]) },
    [`${ORIGIN}/`]: { body: page("/") },
    [`${ORIGIN}/about/`]: { body: page("/about/") },
  };
}

/** Resolves every hostname to a public documentation address, so no DNS is used. */
export const publicLookup = async (_hostname: string) => [{ address: "93.184.216.34" }];
