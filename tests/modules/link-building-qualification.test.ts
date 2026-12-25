/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/** What makes a site a prospect, and what an unknown is called (ADR-0028). */

import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  candidateFrom,
  isHostOf,
  linkablePages,
  pageFor,
  rejectionOf,
  relevanceFrom,
  suppressionList,
  tacticOf,
  topicOf,
} from "../../src/modules/link-building/prospect-qualification.js";

const row = (over: Record<string, unknown> = {}) => ({
  domain_from: "www.plastics-daily.example",
  url_from: "https://www.plastics-daily.example/articles/resin-codes",
  domain_from_rank: 55.4,
  rank: 12,
  page_from_title: "A guide to  resin identification codes",
  anchor: "resin chart",
  ...over,
});
const candidate = (over: Record<string, unknown> = {}) => {
  const found = candidateFrom(row(over), "rival.example");
  if (!found) throw new Error("not a candidate");
  return found;
};

describe("a provider row", () => {
  it("is read by the fields the provider sends, as one normalized site", () => {
    expect(candidate()).toMatchObject({
      domain: "plastics-daily.example",
      domainRating: 55,
      title: "A guide to resin identification codes",
    });
  });

  it.each([
    [
      "without a domain (the field once read here does not exist)",
      { domain_from: undefined, referring_main_domain: "x.example" },
    ],
    ["whose domain is not the page's", { domain_from: "other.example" }],
    ["without a rating", { domain_from_rank: null }],
    [
      "of a bare address",
      { url_from: "https://203.0.113.9/", domain_from: "203.0.113.9", domain_from_is_ip: true },
    ],
    ["with a script for an address", { url_from: "javascript:alert(1)" }],
    ["with an object for text", { url_from: { a: 1 } }],
  ])("%s is no candidate", (_why, over) =>
    expect(candidateFrom(row(over), "rival.example")).toBeNull(),
  );
});

describe("a candidate", () => {
  it("is compared by whole host: a look-alike is another site, a subdomain is not", () => {
    expect(isHostOf("bestroof.example", ["roof.example"])).toBe(false);
    expect(isHostOf("blog.roof.example", ["roof.example"])).toBe(true);
  });

  it.each([
    [{ page_from_status_code: 404 }, "page_gone"],
    [{ backlink_spam_score: 80 }, "spam_score"],
    [{ page_from_external_links: 900 }, "link_list"],
    [{}, null],
  ])("%j is rejected for %s", (over, reason) => expect(rejectionOf(candidate(over))).toBe(reason));

  it("names an approach only when the page does, and never assumes a guest post", () => {
    expect(tacticOf(candidate())).toBeNull();
    expect(tacticOf(candidate({ url_from: "https://plastics-daily.example/blog/x" }))).toBeNull();
    expect(tacticOf(candidate({ url_from: "https://plastics-daily.example/resources/" }))).toBe(
      "resource_page",
    );
    expect(tacticOf(candidate({ url_from: "https://plastics-daily.example/write-for-us" }))).toBe(
      "guest_post",
    );
    expect(
      tacticOf(
        candidate({ url_from: "https://plastics-daily.example/resources/", is_broken: true }),
      ),
    ).toBe("broken_link");
  });

  it.each([[{}], [{ score: "0.9" }], [{ score: Number.NaN }], [{ score: 7 }], [null], [[0.9]]])(
    "has no relevance when the model answers %j",
    (answer) => expect(relevanceFrom(answer)).toBeNull(),
  );
  it("keeps a relevance of 0 as 0", () => expect(relevanceFrom({ score: 0 })).toBe(0));
});

describe("the page a prospect fits", () => {
  const pages = linkablePages(
    [
      { path: "/", indexable: true },
      { path: "/resin-identification-codes", indexable: true },
      { path: "/hidden-resin-codes", indexable: false },
      { path: "/services", indexable: true },
    ],
    [{ keyword: "plastic resin buyers", targetPage: "/services" }, null, { keyword: 4 }],
  );

  it("is a declared, indexable page that shares its subject", () => {
    expect(pageFor(topicOf(candidate()), pages)?.path).toBe("/resin-identification-codes");
  });

  it("is none when only one word is shared, or nothing is known of the page", () => {
    expect(
      pageFor(
        topicOf(candidate({ page_from_title: "Resin art for beginners", anchor: "" })),
        pages,
      ),
    ).toBeNull();
    expect(pageFor(topicOf(candidate({ page_from_title: null, anchor: null })), pages)).toBeNull();
  });
});

describe("the suppression list", () => {
  const list = suppressionList({
    outreach: { suppressed: ["No-Thanks.example", "Editor@Mag.example", 4, "nonsense"] },
  });
  it.each([
    ["no-thanks.example", null, true],
    ["blog.no-thanks.example", null, true],
    [null, "anyone@no-thanks.example", true],
    ["mag.example", null, false],
    ["mag.example", " EDITOR@mag.example ", true],
    ["mag.example", "other@mag.example", false],
  ])("%s / %s: %s", (domain, email, barred) => expect(list.covers(domain, email)).toBe(barred));

  it.each([undefined, null, {}, { outreach: null }, { outreach: { suppressed: "x" } }])(
    "bars nobody when the config holds %j",
    (config) => expect(suppressionList(config).covers("a.example", "a@a.example")).toBe(false),
  );
});
