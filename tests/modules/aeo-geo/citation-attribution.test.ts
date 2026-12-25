/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/** Whose page an answer engine cited: declared hosts only, never a URL's text. */

import { describe, expect, it } from "vitest";
import {
  bareHosts,
  classifyCitations,
  clientHosts,
  isClientCitation,
} from "../../../src/modules/aeo-geo/citation-attribution.js";

const CONFIG = {
  former_addresses: [{ host: "client-site.vercel.app", movedAt: "2026-01-01", contractId: "c" }],
  discoverability: {
    schema: "l9.discoverability-site-spec/v1",
    origin: "https://www.client.example",
    pages: [{ path: "/", indexable: true }],
    aliases: ["client-brand.example"],
  },
};
const HOSTS = clientHosts("client.example", CONFIG);

describe("the client's own pages", () => {
  it.each([
    "https://client.example/",
    "https://www.client.example/services?ref=x#top",
    "http://CLIENT.example/old",
    "https://client.example./",
    "https://client.example:443/",
    "https://client-brand.example/",
    "https://client-site.vercel.app/revops",
  ])("credits a declared host: %s", (url) => {
    expect(isClientCitation(url, HOSTS)).toBe(true);
  });

  it.each([
    ["a host that only starts with the client's", "https://client.example.evil.example/"],
    ["a host that only ends with the client's", "https://notclient.example/"],
    ["the client's address in a query", "https://evil.example/?u=https://client.example/"],
    ["the client's address in a path", "https://evil.example/client.example/"],
    ["the client's address in a fragment", "https://evil.example/#client.example"],
    ["the client's address as credentials", "https://client.example@evil.example/"],
    ["another port on the client's host", "https://client.example:8443/"],
    ["an undeclared subdomain", "https://blog.client.example/"],
    ["another tenant of a shared host", "https://other-tenant.vercel.app/"],
    ["a lookalike letter", "https://cliеnt.example/"],
    ["no web address", "javascript:location='https://client.example/'"],
    ["a file address", "file://client.example/x"],
    ["plain text", "client.example"],
    ["nothing", ""],
  ])("refuses %s", (_name, url) => {
    expect(isClientCitation(url, HOSTS)).toBe(false);
  });

  it("does not credit one client with another's host", () => {
    expect(isClientCitation("https://client.example/", clientHosts("other.example", {}))).toBe(
      false,
    );
  });

  it("names no host for a domain that holds none", () => {
    expect(clientHosts("localhost", {}).size).toBe(0);
    expect(clientHosts("", null).size).toBe(0);
  });
});

describe("the other pages an answer cites", () => {
  const parties = {
    clientHosts: HOSTS,
    rankedRivals: bareHosts(["www.rival.example", "yelp.com", "blog.client.example"]),
  };
  const classify = (...citations: string[]) => {
    const result = classifyCitations("perplexity", "q", parties, { content: "a", citations });
    if (result.status !== "observed") throw new Error("not observed");
    return result;
  };

  it("claims a competitor only for a business the client was seen ranking against", () => {
    const result = classify(
      "https://www.yelp.com/biz/x",
      "https://en.wikipedia.org/wiki/Payroll",
      "https://blog.client.example/post",
      "https://never-seen.example/",
      "https://rival.example/a-very-long-path",
    );
    expect(result.competitorCited).toBe("rival.example");
    expect(result.cited).toBe(false);
    expect(result.sources.map((source) => source.kind)).toEqual([
      "non_competitor",
      "non_competitor",
      "undeclared_subdomain",
      "unverified",
      "competitor",
    ]);
  });

  it("claims no competitor when only directories and strangers are cited", () => {
    expect(classify("https://www.yelp.com/", "https://never-seen.example/").competitorCited).toBe(
      null,
    );
  });

  it("stores a host that fits its column, however long the cited address", () => {
    const url = `https://rival.example/${"a".repeat(400)}`;
    expect(classify(url).competitorCited).toBe("rival.example");
  });

  it("tells a page that was only retrieved from one that was cited", () => {
    const result = classifyCitations("perplexity", "q", parties, {
      content: "a",
      citations: ["https://rival.example/"],
      retrieved: ["https://rival.example/", "https://client.example/"],
    });
    expect(result).toMatchObject({ cited: false, citedUrl: null, clientRetrieved: true });
  });
});
