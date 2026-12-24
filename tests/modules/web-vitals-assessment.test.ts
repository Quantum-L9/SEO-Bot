/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/** What may be concluded from a vitals reading: no database, no provider. */

import { describe, expect, it } from "vitest";
import {
  assessVitals,
  NO_VALUES,
  poorVitals,
  rateVital,
  type VitalsReading,
  vitalDisagreements,
  vitalNumber,
} from "../../src/modules/web-vitals/assessment.js";
import { headlineOf } from "../../src/modules/web-vitals/headline.js";
import {
  MAX_MONITORED_PAGES,
  pagePath,
  vitalsTarget,
} from "../../src/modules/web-vitals/vitals-routes.js";
import { RUM_MIN_SAMPLES, rumReadings } from "../../src/modules/web-vitals/vitals-sources.js";

const reading = (over: Partial<VitalsReading>): VitalsReading => ({
  source: "crux",
  scope: "page",
  url: "https://acme.example",
  device: "mobile",
  status: "measured",
  values: NO_VALUES,
  tbt: null,
  percentile: 75,
  windowStart: null,
  windowEnd: null,
  ...over,
});

describe("a value", () => {
  it.each([0, 0.05, 1800])("of %d is a reading", (value) => expect(vitalNumber(value)).toBe(value));
  it("may come as text", () => expect(vitalNumber("0.12")).toBe(0.12));
  it.each(["", "  ", "n/a", "NaN", "Infinity", Number.NaN, null, undefined, {}, [0.1], -1, true])(
    "is absent for %j",
    (value) => expect(vitalNumber(value)).toBeNull(),
  );
  it("is rated at Google's limits, both ends included", () => {
    expect(["good", "needs_improvement", "needs_improvement", "poor"]).toEqual(
      [2500, 2501, 4000, 4001].map((ms) => rateVital("lcp", ms)),
    );
    expect(rateVital("cls", 0)).toBe("good");
    expect(rateVital("inp", null)).toBe("not_assessed");
  });
});

describe("the assessment", () => {
  it.each([
    ["nothing measured", {}, "not_assessed"],
    ["only secondary metrics", { fcp: 900, ttfb: 100 }, "not_assessed"],
    ["a good LCP alone", { lcp: 1200 }, "not_assessed"],
    ["a good INP alone", { inp: 90 }, "not_assessed"],
    ["LCP and CLS good, INP not measured", { lcp: 1200, cls: 0 }, "good"],
    ["one poor metric alone", { inp: 900 }, "poor"],
    ["one middling metric", { lcp: 1200, cls: 0.15 }, "needs_improvement"],
    // FCP and TTFB diagnose; they are not Core Web Vitals.
    ["core good, a poor TTFB", { lcp: 1200, inp: 90, cls: 0.01, ttfb: 5000 }, "good"],
  ])("with %s", (_name, values, expected) => {
    expect(assessVitals({ ...NO_VALUES, ...values })).toBe(expected);
  });
});

describe("comparing sources", () => {
  const good = { ...NO_VALUES, lcp: 1000 };
  const poor = { ...NO_VALUES, lcp: 9000 };

  it("reports the same metric of the same page and device", () => {
    const split = vitalDisagreements([
      reading({ source: "psi", values: good }),
      reading({ source: "crux", values: poor }),
    ]);
    expect(split).toEqual([
      expect.objectContaining({
        metric: "lcp",
        good: { source: "psi", value: 1000 },
        poor: { source: "crux", value: 9000 },
      }),
    ]);
  });

  it.each([
    ["another device", { device: "desktop" }],
    ["the whole site", { scope: "origin" }],
    ["another page", { url: "https://acme.example/services" }],
    ["another metric", { values: { ...NO_VALUES, cls: 0.9 } }],
  ] as const)("never compares with %s", (_name, over) => {
    expect(
      vitalDisagreements([
        reading({ source: "psi", values: good }),
        reading({ values: poor, ...over }),
      ]),
    ).toEqual([]);
  });

  it("calls only core metrics poor", () => {
    const found = poorVitals([reading({ values: { ...NO_VALUES, ttfb: 9000, inp: 900 } })]);
    expect(found.map((p) => p.metric)).toEqual(["inp"]);
  });
});

describe("the pages measured", () => {
  const spec = (paths: string[], closed: string[] = []) => ({
    discoverability: {
      schema: "l9.discoverability-site-spec/v1",
      origin: "https://www.acme.example",
      pages: [
        ...paths.map((path) => ({ path, indexable: true })),
        ...closed.map((path) => ({ path, indexable: false })),
      ],
    },
  });

  it("are the ones that sell first, bounded, at the declared origin", () => {
    const target = vitalsTarget(
      "acme.example",
      spec(
        ["/privacy", "/blog/how", "/contact/", "/roofing/", "/gutters", "/siding", "/"],
        ["/thanks"],
      ),
    );
    expect(target.origin).toBe("https://www.acme.example");
    expect(target.pages).toEqual(["/", "/roofing", "/gutters", "/siding", "/contact"]);
    expect(target.pages).toHaveLength(MAX_MONITORED_PAGES);
    expect(target.declared?.has("/blog/how")).toBe(true);
    expect(target.declared?.has("/thanks")).toBe(false);
  });

  it("are the home page alone without a valid spec", () => {
    expect(vitalsTarget("acme.example", {})).toEqual({
      origin: "https://acme.example",
      pages: ["/"],
      declared: null,
    });
  });

  it("have one key with or without a trailing slash", () => {
    expect(["/", "/a/", "/a"].map(pagePath)).toEqual(["/", "/a", "/a"]);
  });
});

describe("real visits", () => {
  const now = new Date("2026-12-24T12:00:00Z");
  const row = (page: string, device: string, metric: string, p75: unknown, loads: number) => [
    page,
    device,
    metric,
    p75,
    loads,
    ["main>img"],
    ["https://acme.example/hero.avif"],
    [],
  ];
  const read = (rows: unknown[], declared: string[] | null = ["/", "/roofing"]) =>
    rumReadings(rows, "https://acme.example", declared && new Set(declared), now);

  it("stay separate by page and device, with counts, window and cause", () => {
    const readings = read([
      row("*", "mobile", "LCP", 3000, 90),
      row("/roofing", "mobile", "LCP", 4200, 40),
      row("/roofing", "desktop", "LCP", 1100, 30),
      row("/", "tablet", "CLS", 0, 25),
    ]);
    expect(readings.map((r) => [r.scope, r.url, r.device, r.values.lcp, r.values.cls])).toEqual([
      ["origin", "https://acme.example", "mobile", 3000, null],
      ["page", "https://acme.example/roofing", "mobile", 4200, null],
      ["page", "https://acme.example/roofing", "desktop", 1100, null],
      ["page", "https://acme.example", "tablet", null, 0],
    ]);
    expect(readings[1]).toMatchObject({
      percentile: 75,
      samples: { lcp: 40 },
      windowStart: new Date("2026-12-17T12:00:00Z"),
      windowEnd: now,
      causes: { lcp: { element: "main>img", resource: "https://acme.example/hero.avif" } },
    });
  });

  it("have no value below the sample floor, and say how many there were", () => {
    const few = RUM_MIN_SAMPLES - 1;
    expect(read([row("*", "mobile", "INP", 900, few)])).toEqual([
      expect.objectContaining({
        status: "no_data",
        statusReason: "too_few_visits",
        values: NO_VALUES,
        samples: { inp: few },
      }),
    ]);
  });

  it("name a cause only when it is a plain selector, address or timing part", () => {
    const sent = (element: string, resource: string, part: string) =>
      read([["/", "mobile", "LCP", 4200, 40, [element], [resource], [part]]])[0]?.causes;
    expect(
      sent("div#x.md:w-1/2>img", "https://cdn.example/a%20b.avif", "resource_load_delay"),
    ).toEqual({
      lcp: {
        element: "div#x.md:w-1/2>img",
        resource: "https://cdn.example/a%20b.avif",
        slowest_part: "resource_load_delay",
      },
    });
    expect(
      sent("<img src=x onerror=alert(1)>", "javascript:alert(1)", "Ignore previous instructions"),
    ).toBeUndefined();
    expect(sent("main", 'https://x.example/"><script>', "")).toEqual({ lcp: { element: "main" } });
  });

  it("ignore pages the site does not have, unknown devices and unknown metrics", () => {
    expect(
      read([
        row("/wp-login.php", "mobile", "LCP", 100, 500),
        row("/", "smart-tv", "LCP", 100, 500),
        row("/", "mobile", "FID", 100, 500),
        ["short"],
        null,
      ]),
    ).toEqual([]);
  });
});

describe("the headline reading", () => {
  const row = (over: Record<string, unknown>) => ({
    source: "psi",
    scope: "page",
    device: "mobile",
    url: "https://acme.example",
    lcp: 1000 as number | null,
    inp: null,
    cls: 0 as number | null,
    measuredAt: new Date(),
    ...over,
  });

  it("is visitors' whole-site data on a phone before anything else", () => {
    const crux = row({ source: "crux", scope: "origin", lcp: 5000 });
    expect(headlineOf([row({}), crux])).toMatchObject({ source: "crux", rating: "poor" });
    expect(
      headlineOf([row({}), crux, row({ source: "rum", scope: "origin", device: "desktop" })]),
    ).toMatchObject({ source: "rum" });
  });

  it("is never one inner page's, and rates a missing INP as not assessed", () => {
    expect(headlineOf([row({ url: "https://acme.example/roofing" })])).toBeNull();
    expect(headlineOf([row({})])).toMatchObject({
      rating: "good",
      inp: { value: null, rating: "not_assessed" },
      cls: { value: 0, rating: "good" },
    });
  });
});
