/* L9_META
 * layer: test
 * role: module_test_fixture
 * status: active
 */

/**
 * A recorded-fixture HTTP double: a map of absolute URL → response. Unknown URLs
 * answer 404. It records every request so tests can prove no credential was sent.
 * No network, no DNS.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseDiscoverabilityContract } from "../../../src/modules/web-vitals/discoverability-contract.js";

export interface FakeResponse {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  /** Final URL after redirects, when the request was redirected. */
  finalUrl?: string;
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
    const response = new Response(entry?.body ?? "not found", {
      status: entry ? (entry.status ?? 200) : 404,
      headers: entry?.headers,
    });
    Object.defineProperty(response, "url", { value: entry?.finalUrl ?? url });
    return response;
  }) as typeof fetch;
}

export const contractPath = fileURLToPath(
  new URL("../../fixtures/discoverability/discoverability_contract.assumed.json", import.meta.url),
);

export function assumedContract() {
  return parseDiscoverabilityContract(readFileSync(contractPath, "utf8"), contractPath);
}

export const ORIGIN = "https://www.site.example";

const LONG_TEXT =
  "Site Example helps operations teams run reliable services. This paragraph is real server-rendered " +
  "copy that a crawler reads without executing JavaScript, describing the offer, the audience, the " +
  "process and how to get in touch, so the page is substantive on first byte.";

export function page(
  path: string,
  opts: {
    title?: string;
    canonical?: string[];
    head?: string;
    body?: string;
    jsonLd?: string[];
  } = {},
): string {
  const canonicals = opts.canonical ?? [`${ORIGIN}${path}`];
  const jsonLd = opts.jsonLd ?? [
    JSON.stringify({
      "@context": "https://schema.org",
      "@type": "WebPage",
      url: `${ORIGIN}${path}`,
      name: opts.title ?? "Site Example",
    }),
  ];
  return [
    "<!doctype html><html><head>",
    `<title>${opts.title ?? `Site Example ${path}`}</title>`,
    ...canonicals.map((c) => `<link rel="canonical" href="${c}">`),
    ...jsonLd.map((j) => `<script type="application/ld+json">${j}</script>`),
    opts.head ?? "",
    "</head><body>",
    opts.body ?? `<h1>Heading ${path}</h1><p>${LONG_TEXT}</p>`,
    "</body></html>",
  ].join("");
}

export function sitemap(paths: string[], origin = ORIGIN): string {
  const urls = paths.map((p) => `<url><loc>${origin}${p}</loc></url>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
}

/** A fully discoverable two-page site. Tests mutate a copy to inject one defect. */
export function goodSite(): SiteMap {
  return {
    [`${ORIGIN}/robots.txt`]: {
      body: `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    },
    [`${ORIGIN}/sitemap.xml`]: { body: sitemap(["/", "/about"]) },
    [`${ORIGIN}/`]: { body: page("/") },
    [`${ORIGIN}/about`]: { body: page("/about") },
  };
}

export const SITE = {
  productionOrigin: ORIGIN,
  publicPaths: ["/", "/about"],
  privatePaths: [] as string[],
  noindexPaths: [] as string[],
};
