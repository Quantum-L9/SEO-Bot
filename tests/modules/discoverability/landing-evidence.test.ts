/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * ADR-0029: when SEO-Bot may say that a page is verified. The verifier runs for real over
 * a recorded site; the store is a list, and `tests/live/advertising.live.test.ts` runs the
 * same decisions on Postgres.
 */

import { describe, expect, it } from "vitest";
import type { LastProductionRelease } from "../../../src/api/clients/improvement-stamps.js";
import { verifyDiscoverability } from "../../../src/modules/web-vitals/discoverability-verifier.js";
import {
  FIRST_CHECK_MS,
  type LandingEvidenceStore,
  landingEvidence,
  pageVerdicts,
  recordLandingEvidence,
  type StoredEvidence,
  VERDICT_VALID_MS,
} from "../../../src/modules/web-vitals/landing-evidence.js";
import type { TransportReport } from "../../../src/modules/web-vitals/transport-checks.js";
import {
  fakeFetch,
  goodSite,
  ORIGIN,
  page,
  publicLookup,
  type SiteMap,
  siteSpec,
  vendoredContract,
} from "./fake-site.js";

const READY = "2026-12-20T10:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(READY) + ms);
const MINUTE = 60_000;
const ABOUT = `${ORIGIN}/about/`;
const DIGEST = "d".repeat(64);

function release(contractId = "c:build:1", more: Partial<LastProductionRelease> = {}) {
  return {
    contractId,
    readyAt: READY,
    routes: [
      { path: "/", content_digest: "e".repeat(64) },
      { path: "/about", content_digest: DIGEST },
    ],
    siteSpec: { origin: ORIGIN, digest: "spec-1" },
    comparison: { comparedWith: null, unchanged: [], known: [] },
    ...more,
  } satisfies LastProductionRelease;
}

/** The report of a transport run without findings. The fixture's check contract (1.1.0) has none. */
const TRANSPORT = {} as TransportReport;

const check = async (site: SiteMap, spec = siteSpec()) => ({
  ...(await verifyDiscoverability(vendoredContract(), spec, {
    fetchImpl: fakeFetch(site),
    lookup: publicLookup,
  })),
  transport: TRANSPORT,
});

class Rows implements LandingEvidenceStore {
  rows: Array<StoredEvidence & { contractId: string }> = [];
  constructor(public live: LastProductionRelease | null) {}
  currentRelease = async () => this.live;
  record = async (_client: string, contractId: string, evidence: StoredEvidence) => {
    this.rows.unshift({ contractId, ...evidence });
  };
  ofRelease = async (_client: string, contractId: string) =>
    this.rows.filter((row) => row.contractId === contractId);
}

/** Runs one check that started `ms` after the release, on a config that names `checked`. */
async function run(
  store: Rows,
  site: SiteMap,
  ms: number,
  checked = store.live,
  spec = siteSpec(),
  specDigest = "spec-1",
) {
  return recordLandingEvidence(store, {
    clientId: "client",
    clientConfig: {
      last_production_release: checked,
      discoverability: { site_spec_digest: specDigest },
    },
    startedAt: at(ms),
    spec,
    report: await check(site, spec),
  });
}
const ask = (store: Rows, ms: number, url = ABOUT) => landingEvidence("client", url, at(ms), store);

describe("one verdict per page", () => {
  it("passes a page no finding names, and names what failed on the other", async () => {
    const site = goodSite();
    site[ABOUT] = { body: page("/about/", { canonical: [] }) };
    const verdicts = pageVerdicts(siteSpec(), await check(site));
    expect(verdicts).toEqual([
      { url: `${ORIGIN}/`, verification: "pass", checks: [] },
      { url: ABOUT, verification: "fail", checks: ["page.canonical"] },
    ]);
  });

  it("fails a page that answers an error, and calls one it could not reach not_run", async () => {
    const site = goodSite();
    site[ABOUT] = { status: 503, body: "" };
    const down = pageVerdicts(siteSpec(), await check(site));
    expect(down[1]).toMatchObject({ verification: "fail", checks: ["page.public_200"] });

    const answering = fakeFetch(goodSite());
    const report = await verifyDiscoverability(vendoredContract(), siteSpec(), {
      lookup: publicLookup,
      fetchImpl: async (input, init) => {
        if (String(input) === ABOUT) throw new Error("timeout");
        return answering(input, init);
      },
    });
    const [, unreached] = pageVerdicts(siteSpec(), report);
    expect(unreached?.verification).toBe("not_run");
    expect(unreached?.checks).toContain("page.public_200");
  });

  it("holds a transport failure against every page, and a robots.txt one against none", () => {
    const finding = (checkId: string, url: string) =>
      ({ checkId, url, status: "fail", detail: "" }) as const;
    const robots = pageVerdicts(siteSpec(), {
      findings: [finding("robots.names_sitemap", `${ORIGIN}/robots.txt`)],
      transport: TRANSPORT,
    });
    expect(robots.map((p) => p.verification)).toEqual(["pass", "pass"]);
    const transport = pageVerdicts(siteSpec(), {
      findings: [finding("transport.certificate_valid", ORIGIN)],
      transport: TRANSPORT,
    });
    expect(transport.map((p) => p.verification)).toEqual(["fail", "fail"]);
  });

  it("holds mixed content against the page that has it, and no other", () => {
    const verdicts = pageVerdicts(siteSpec(), {
      findings: [{ checkId: "transport.no_mixed_content", url: ABOUT, status: "fail", detail: "" }],
      transport: TRANSPORT,
    });
    expect(verdicts.map((p) => p.verification)).toEqual(["pass", "fail"]);
  });

  it("passes nothing when the check contract does not look at the origin (1.1.0)", () => {
    const verdicts = pageVerdicts(siteSpec(), { findings: [], transport: null });
    expect(verdicts.map((p) => [p.verification, p.checks])).toEqual([
      ["not_run", ["transport"]],
      ["not_run", ["transport"]],
    ]);
  });

  it("gives a page behind a login no verdict, although its check passes", () => {
    const spec = siteSpec({
      pages: [
        { path: "/", indexable: true },
        { path: "/account/", indexable: false, protected: true },
      ],
    });
    expect(pageVerdicts(spec, { findings: [], transport: TRANSPORT }).map((p) => p.url)).toEqual([
      `${ORIGIN}/`,
    ]);
  });
});

describe("a verdict belongs to the release it was checked under", () => {
  it("answers with the release, its own dates and the page's digest", async () => {
    const store = new Rows(release());
    expect(await run(store, goodSite(), MINUTE)).toBe("recorded");
    expect(await ask(store, 5 * MINUTE)).toMatchObject({
      outcome: "found",
      release: { contractId: "c:build:1" },
      contentDigest: DIGEST,
      verdict: { verification: "pass" },
      checkedAt: at(MINUTE),
      validUntil: at(MINUTE + VERDICT_VALID_MS),
    });
  });

  it("keeps nothing for a check that began or ended under another release", async () => {
    const store = new Rows(release());
    expect(await run(store, goodSite(), MINUTE, release("c:build:0"))).toBe("release_changed");
    expect(await run(store, goodSite(), MINUTE, null)).toBe("no_release");
    store.live = release("c:build:1", { withdrawn: true });
    expect(await run(store, goodSite(), MINUTE, release())).toBe("release_changed");
    expect(store.rows).toEqual([]);
  });

  it("keeps nothing for a check that used a preview's site spec on the live pages", async () => {
    const store = new Rows(release());
    expect(await run(store, goodSite(), MINUTE, store.live, siteSpec(), "spec-2")).toBe(
      "other_site_spec",
    );
    store.live = release("c:build:1", { siteSpec: undefined });
    expect(await run(store, goodSite(), MINUTE)).toBe("other_site_spec");
    expect(store.rows).toEqual([]);
    expect(await ask(store, 1)).toEqual({ outcome: "missing", reason: "not_verified" });
  });

  it("does not carry a verdict over to the next release", async () => {
    const store = new Rows(release());
    await run(store, goodSite(), MINUTE);
    store.live = release("c:build:2", { recordedAt: at(3_600_000).toISOString() });
    const pending = { outcome: "unavailable", reason: "verification_pending" };
    expect(await ask(store, 3_600_000 + FIRST_CHECK_MS - 1)).toEqual(pending);
    // It stays unanswered for a bounded time only.
    expect(await ask(store, 3_600_000 + FIRST_CHECK_MS)).toEqual({
      outcome: "missing",
      reason: "not_verified",
    });
  });

  it("returns an expired verdict with its own dates, and never renews it", async () => {
    const store = new Rows(release());
    await run(store, goodSite(), MINUTE);
    const late = await ask(store, 10 * VERDICT_VALID_MS);
    expect(late).toMatchObject({ outcome: "found", validUntil: at(MINUTE + VERDICT_VALID_MS) });
  });

  it("lets the newest decision answer, and a check that could not tell change nothing", async () => {
    const store = new Rows(release());
    const evidence = (ms: number, verification: "pass" | "fail" | "not_run") =>
      store.record("client", "c:build:1", {
        checkedAt: at(ms).toISOString(),
        checkContractVersion: "1.3.0",
        pages: [{ url: ABOUT, verification, checks: [] }],
      });
    await evidence(1, "not_run");
    expect(await ask(store, 2)).toMatchObject({ outcome: "unavailable" });
    expect(await ask(store, FIRST_CHECK_MS)).toMatchObject({
      outcome: "found",
      verdict: { verification: "not_run" },
    });
    await evidence(2, "pass");
    await evidence(3, "not_run");
    expect(await ask(store, 4)).toMatchObject({
      verdict: { verification: "pass" },
      checkedAt: at(2),
    });
    await evidence(5, "fail");
    expect(await ask(store, 6)).toMatchObject({ verdict: { verification: "fail" } });
  });
});

describe("what is missing", () => {
  it("is a released page under another spelling than the site's own", async () => {
    const store = new Rows(release());
    await run(store, goodSite(), MINUTE);
    expect(await ask(store, 5 * MINUTE)).toMatchObject({ outcome: "found" });
    expect(await ask(store, 5 * MINUTE, `${ORIGIN}/about`)).toEqual({
      outcome: "missing",
      reason: "not_verified",
    });
  });

  it("is a client without a production release, and one whose release was withdrawn", async () => {
    expect(await ask(new Rows(null), 1)).toEqual({ outcome: "missing", reason: "no_release" });
    expect(await ask(new Rows(release("c", { withdrawn: true })), 1)).toEqual({
      outcome: "missing",
      reason: "release_withdrawn",
    });
  });

  it.each([
    ["another path", `${ORIGIN}/pricing/`],
    ["another host with the same path", "https://other.example/about/"],
    ["the bare domain when the site is on www", "https://site.example/about/"],
    ["http", "http://www.site.example/about/"],
    ["a query", `${ABOUT}?utm_source=x`],
    ["an empty query", `${ABOUT}?`],
    ["a fragment", `${ABOUT}#form`],
    ["a login", "https://user:pw@www.site.example/about/"],
    ["no URL", "about"],
  ])("is an address that is no page of the release: %s", async (_name, url) => {
    const store = new Rows(release());
    await run(store, goodSite(), MINUTE);
    expect(await ask(store, 5 * MINUTE, url)).toEqual({
      outcome: "missing",
      reason: "page_not_in_release",
    });
  });
});
