import { describe, expect, it } from "vitest";
import {
  buildOutcomeReport,
  failedSections,
  OUTCOME_REPORT_SCHEMA,
  type OutcomeReportInput,
  previousWeekPeriod,
  renderOutcomeReportMarkdown,
} from "../../src/reporting/outcome-report.js";

const from = new Date("2026-11-09T00:00:00.000Z");
const to = new Date("2026-11-16T00:00:00.000Z");
const d = (iso: string) => new Date(iso);

function emptyInput(config: unknown = {}): OutcomeReportInput {
  return {
    client: { id: "c-1", name: "Quantum AI Partners", domain: "quantumaipartners.com", config },
    period: { from, to },
    generatedAt: d("2026-11-16T07:00:00.000Z"),
    rankings: [],
    rankingsBefore: [],
    vitals: [],
    vitalsBefore: [],
    citations: [],
    llmUsage: [],
    leadAttempts: { status: "no_data", reason: "project_not_mapped" },
    searchConsole: {
      property: "https://quantumaipartners.com/",
      totals: [],
      topPages: [],
      topQueries: [],
    },
    referringDomains: { target: "quantumaipartners.com", snapshots: [] },
    growth: {
      engagement: { rows: [], coverage: [], days: 7 },
      links: [],
      changes: {
        waitingForApproval: 0,
        waitingForRelease: 0,
        releasedInPeriod: 0,
        measuring: 0,
        verdicts: [],
      },
    },
  };
}

function populatedInput(): OutcomeReportInput {
  const input = emptyInput({
    canonicalClientId: "quantumaipartners_com",
    targetKeywords: [
      { keyword: "ai consulting", priority: "high" },
      { keyword: "ai strategy partner", priority: "medium" },
      { keyword: "llm integration", priority: "low" },
    ],
  });
  const rk = (keyword: string, position: number | null, at: string) => ({
    keyword,
    position,
    url: position === null ? null : "https://quantumaipartners.com/",
    device: "desktop",
    checkedAt: d(at),
  });
  input.rankingsBefore = [
    rk("ai consulting", 14, "2026-11-08T06:00:00Z"),
    rk("ai consulting", 18, "2026-11-01T06:00:00Z"),
  ];
  input.rankings = [
    rk("ai consulting", 11, "2026-11-10T06:00:00Z"),
    rk("ai consulting", 9, "2026-11-15T06:00:00Z"),
    rk("ai strategy partner", null, "2026-11-10T06:00:00Z"),
    rk("ai strategy partner", 42, "2026-11-15T06:00:00Z"),
  ];
  input.vitalsBefore = [
    {
      url: "https://quantumaipartners.com",
      source: "psi",
      scope: "page",
      device: "mobile",
      status: "measured",
      percentile: null,
      tbt: 120,
      lcp: 3100,
      inp: 240,
      cls: 0.12,
      rating: "needs-improvement",
      measuredAt: d("2026-11-08T18:00:00Z"),
    },
  ];
  input.vitals = [
    {
      url: "https://quantumaipartners.com",
      source: "psi",
      scope: "page",
      device: "mobile",
      status: "measured",
      percentile: null,
      tbt: 120,
      lcp: 2900,
      inp: 210,
      cls: 0.1,
      rating: "needs-improvement",
      measuredAt: d("2026-11-10T00:00:00Z"),
    },
    {
      url: "https://quantumaipartners.com",
      source: "psi",
      scope: "page",
      device: "mobile",
      status: "measured",
      percentile: null,
      tbt: 120,
      lcp: 2200,
      inp: 180,
      cls: 0.05,
      rating: "good",
      measuredAt: d("2026-11-15T18:00:00Z"),
    },
  ];
  input.citations = [
    {
      query: "best ai consulting firm",
      platform: "perplexity",
      cited: true,
      citedUrl: "https://quantumaipartners.com/",
      competitorCited: null,
      checkedAt: d("2026-11-11T09:00:00Z"),
    },
    {
      query: "ai strategy partner",
      platform: "perplexity",
      cited: false,
      citedUrl: null,
      competitorCited: "rival.ai",
      checkedAt: d("2026-11-11T09:00:00Z"),
    },
    {
      query: "best ai consulting firm",
      platform: "chatgpt",
      cited: false,
      citedUrl: null,
      competitorCited: null,
      checkedAt: d("2026-11-11T09:00:00Z"),
    },
  ];
  input.llmUsage = [
    { module: "aeo-geo", cost: 0.0123 },
    { module: "aeo-geo", cost: 0.004 },
    { module: "serp-intelligence", cost: 0.05 },
  ];
  return input;
}

describe("buildOutcomeReport — populated period", () => {
  const report = buildOutcomeReport(populatedInput());

  it("identifies the report and client", () => {
    expect(report.schema).toBe(OUTCOME_REPORT_SCHEMA);
    expect(report.client).toEqual({
      id: "c-1",
      canonicalClientId: "quantumaipartners_com",
      name: "Quantum AI Partners",
      domain: "quantumaipartners.com",
    });
    expect(report.period).toEqual({ from: from.toISOString(), to: to.toISOString() });
  });

  it("computes keyword deltas from the last pre-period observation", () => {
    expect(report.rankings.status).toBe("ok");
    const byKw = Object.fromEntries(
      (report.rankings.data?.keywords ?? []).map((k) => [k.keyword, k]),
    );
    expect(byKw["ai consulting"]).toMatchObject({
      status: "ranking",
      position: 9,
      startPosition: 14,
      delta: 5,
      tracked: true,
      priority: "high",
      observations: 2,
    });
    // No pre-period data: start is the first in-period check, which was unranked.
    expect(byKw["ai strategy partner"]).toMatchObject({
      status: "ranking",
      position: 42,
      startPosition: null,
      delta: null,
    });
    // Tracked but never checked: reported honestly, never estimated.
    expect(byKw["llm integration"]).toMatchObject({
      status: "no_data",
      position: null,
      startPosition: null,
      delta: null,
      observations: 0,
    });
    expect(report.rankings.data?.summary).toEqual({
      keywords: 3,
      withData: 2,
      improved: 1,
      declined: 0,
      unchanged: 0,
      enteredResults: 1,
      leftResults: 0,
    });
  });

  it("reports the latest Core Web Vitals with the pre-period comparison", () => {
    expect(report.coreWebVitals.status).toBe("ok");
    expect(report.coreWebVitals.data?.measurements).toEqual([
      {
        url: "https://quantumaipartners.com",
        source: "psi",
        scope: "page",
        device: "mobile",
        percentile: null,
        tbtMs: 120,
        lcpMs: 2200,
        inpMs: 180,
        cls: 0.05,
        rating: "good",
        measuredAt: "2026-11-15T18:00:00.000Z",
        previous: { lcpMs: 3100, inpMs: 240, cls: 0.12, measuredAt: "2026-11-08T18:00:00.000Z" },
      },
    ]);
  });

  it("never compares a page with the whole site, and reports only measured rows", () => {
    const input = populatedInput();
    const [row] = input.vitals;
    if (!row) throw new Error("fixture has no vitals");
    input.vitals = [{ ...row, scope: "origin" }];
    expect(buildOutcomeReport(input).coreWebVitals.data?.measurements).toEqual([
      expect.objectContaining({ scope: "origin", previous: null }),
    ]);
    // An average from before scopes were recorded, then a provider that failed.
    input.vitals = [{ ...row, scope: null }];
    expect(buildOutcomeReport(input).coreWebVitals.status).toBe("no_data");
    input.vitals = [{ ...row, status: "failed", lcp: null, inp: null, cls: null }];
    expect(buildOutcomeReport(input).coreWebVitals).toMatchObject({
      status: "no_data",
      note: expect.stringContaining("failed"),
    });
  });

  it("aggregates AI citation checks by platform", () => {
    expect(report.aiCitations.status).toBe("ok");
    expect(report.aiCitations.data).toMatchObject({
      checks: 3,
      cited: 1,
      citationRatePct: 33.3,
      byPlatform: [
        { platform: "chatgpt", checks: 1, cited: 0 },
        { platform: "perplexity", checks: 2, cited: 1 },
      ],
    });
  });

  it("sums recorded LLM spend and states what it excludes", () => {
    expect(report.spend.status).toBe("ok");
    expect(report.spend.data).toEqual({
      llmUsd: 0.0663,
      llmCalls: 3,
      byModule: [
        { module: "aeo-geo", usd: 0.0163, calls: 2 },
        { module: "serp-intelligence", usd: 0.05, calls: 1 },
      ],
    });
    expect(report.spend.note).toMatch(/not metered/);
  });

  it("never invents leads", () => {
    expect(report.leads).toMatchObject({ status: "no_data", data: null });
    expect(report.leads.note).toMatch(/No data yet/);
  });

  it("reports form submit attempts as attempts, never as leads", () => {
    const input = populatedInput();
    input.leadAttempts = {
      status: "ok",
      attempts: 3,
      pageviews: 120,
      host: "quantumaipartners.com",
    };
    const withLeads = buildOutcomeReport(input);
    expect(withLeads.leads).toMatchObject({
      status: "ok",
      data: { formSubmitAttempts: 3, pageviews: 120, host: "quantumaipartners.com" },
    });
    const md = renderOutcomeReportMarkdown(withLeads);
    expect(md).toContain("Lead form submit attempts: 3.");
    expect(md).toMatch(/does not confirm that a form was accepted, delivered/);
    expect(md).not.toMatch(/leads received|\d+ leads/i);
  });

  it.each([
    ["project_not_mapped", /no PostHog project is mapped/],
    ["query_key_missing", /no PostHog query key/],
    ["host_unknown", /no usable domain/],
    ["query_failed", /query failed/],
    ["no_events", /tracking is not confirmed/],
  ] as const)("says precisely why there is no attempt count: %s", (reason, note) => {
    const leads = buildOutcomeReport({
      ...emptyInput(),
      leadAttempts: { status: "no_data", reason },
    }).leads;
    expect(leads).toMatchObject({ status: "no_data", data: null });
    expect(leads.note).toMatch(note);
  });

  it("renders a markdown summary with every section and its source", () => {
    const md = renderOutcomeReportMarkdown(report);
    expect(md).toContain("# SEO outcome report — quantumaipartners.com");
    expect(md).toContain("| ai consulting | 9 | 14 | ▲ 5 | ranking |");
    expect(md).toContain("| llm integration | — | — | — | no data yet |");
    expect(md).toContain("Cited in 1 of 3 checks (33.3%).");
    expect(md).toContain("LLM spend: $0.0663 across 3 calls.");
    for (const section of [
      report.rankings,
      report.coreWebVitals,
      report.aiCitations,
      report.searchConsole,
      report.referringDomains,
      report.leads,
      report.engagement,
      report.funnel,
      report.links,
      report.changes,
      report.spend,
    ]) {
      expect(md).toContain(`_Source: ${section.source}_`);
    }
  });
});

describe("buildOutcomeReport — Search Console", () => {
  const total = (date: string, clicks: number, impressions: number, position: number) => ({
    date,
    clicks,
    impressions,
    position,
  });

  /** One stored day per date from `from` to `to`. */
  const daily = (
    from: string,
    to: string,
    of: (i: number) => [clicks: number, impressions: number, position: number],
  ) => {
    const rows: ReturnType<typeof total>[] = [];
    for (let at = Date.parse(from), i = 0; at <= Date.parse(to); at += 86_400_000, i++) {
      rows.push(total(new Date(at).toISOString().slice(0, 10), ...of(i)));
    }
    return rows;
  };

  it("compares whole windows, so Google's reporting lag shows no drop", () => {
    // Steady traffic. When the report runs, only Mon-Thu of the week is final.
    const input = emptyInput();
    input.searchConsole = {
      property: "sc-domain:quantumaipartners.com",
      totals: daily("2026-10-27", "2026-11-12", () => [10, 100, 5]),
      topPages: [],
      topQueries: [],
    };
    const section = buildOutcomeReport(input).searchConsole;
    expect(section.data).toMatchObject({
      windowDays: 7,
      current: { from: "2026-11-06", to: "2026-11-12", days: 7, clicks: 70 },
      previous: { from: "2026-10-30", to: "2026-11-05", days: 7, clicks: 70 },
    });
    expect(section.note).toContain(
      "2026-11-06 to 2026-11-12, compared with 2026-10-30 to 2026-11-05",
    );
  });

  it("weights position by impressions and keeps a query inside its cell", () => {
    const input = emptyInput();
    input.searchConsole = {
      property: "sc-domain:quantumaipartners.com",
      totals: [
        ...daily("2026-10-30", "2026-11-05", () => [1, 50, 20]),
        // One busy day at 3 among quiet ones at 10: the plain average would be 9.
        ...daily("2026-11-06", "2026-11-12", (i) => (i === 0 ? [40, 940, 3] : [1, 10, 10])),
      ],
      topPages: [
        { key: "https://quantumaipartners.com/", clicks: 9, impressions: 300, position: 6.25 },
      ],
      topQueries: [
        { key: "ai | consulting\n| fake | row", clicks: 1, impressions: 0, position: null },
        { key: "a\\| b\\", clicks: 1, impressions: 0, position: null },
      ],
    };
    const report = buildOutcomeReport(input);
    expect(report.searchConsole).toMatchObject({
      status: "ok",
      data: {
        current: { clicks: 46, impressions: 1000, ctrPct: 4.6, averagePosition: 3.4 },
        previous: { clicks: 7, impressions: 350, ctrPct: 2, averagePosition: 20 },
      },
    });
    const md = renderOutcomeReportMarkdown(report);
    expect(md).toContain(
      "| Latest 7 days | 2026-11-06 to 2026-11-12 | 7 | 46 | 1000 | 4.6 | 3.4 |",
    );
    expect(md).toContain("| 7 days before | 2026-10-30 to 2026-11-05 | 7 | 7 | 350 | 2 | 20 |");
    expect(md).toContain("| https://quantumaipartners.com/ | 9 | 300 | 3 | 6.3 |");
    // A search query is text a stranger typed: it stays inside its own cell.
    expect(md).toContain("| ai \\| consulting \\| fake \\| row | 1 | 0 | — | — |");
    // Its own backslashes are escaped first, so none can free a pipe.
    expect(md).toContain("| a\\\\\\| b\\\\ | 1 | 0 | — | — |");
  });

  it("offers no comparison when a day of either window is missing, and says so", () => {
    const input = emptyInput();
    input.searchConsole = {
      property: "sc-domain:quantumaipartners.com",
      totals: daily("2026-11-03", "2026-11-12", () => [10, 100, 5]),
      topPages: [],
      topQueries: [],
    };
    const section = buildOutcomeReport(input).searchConsole;
    expect(section.data).toMatchObject({ current: { days: 7 }, previous: null });
    expect(section.note).toContain(
      "not compared with 2026-10-30 to 2026-11-05, because 7 and 3 of 7 days are stored",
    );
  });

  it("says that the last pull failed instead of blaming Google's delay", () => {
    const input = emptyInput({ discoverability: { capabilities: { search_performance: true } } });
    if ("unavailable" in input.searchConsole) throw new Error("fixture");
    input.searchConsole.lastFailure = { at: "2026-11-15T11:00:00.000Z", error: "HTTP 403" };
    const { note } = buildOutcomeReport(input).searchConsole;
    expect(note).toContain("The last pull failed on 2026-11-15: HTTP 403");
    expect(note).not.toContain("2-3 days late");
  });

  it("names a missing migration, and a refused property only when collection is on", () => {
    const missing = emptyInput();
    missing.searchConsole = { unavailable: "Apply migration 0007.", retry: true };
    missing.referringDomains = { unavailable: "Apply migration 0007.", retry: true };
    const report = buildOutcomeReport(missing);
    expect(report.searchConsole.note).toBe("No data yet: Apply migration 0007.");
    expect(report.referringDomains.note).toBe("No data yet: Apply migration 0007.");
    expect(failedSections(missing)).toEqual(["searchConsole", "referringDomains"]);

    const refused = { unavailable: "the property was refused.", retry: false };
    const off = { ...emptyInput(), searchConsole: refused };
    expect(buildOutcomeReport(off).searchConsole.note).toMatch(/not switched on/);
    const on = {
      ...emptyInput({ discoverability: { capabilities: { search_performance: true } } }),
      searchConsole: refused,
    };
    expect(buildOutcomeReport(on).searchConsole.note).toMatch(/the property was refused/);
    expect(failedSections(on)).toEqual([]);
  });

  it("tells collection being off apart from data that has not arrived", () => {
    expect(buildOutcomeReport(emptyInput()).searchConsole.note).toMatch(/not switched on/);
    const on = emptyInput({ discoverability: { capabilities: { search_performance: true } } });
    on.searchConsole = {
      property: "https://quantumaipartners.com/",
      totals: [total("2026-11-07", 2, 100, 20)],
      topPages: [],
      topQueries: [],
    };
    const section = buildOutcomeReport(on).searchConsole;
    expect(section).toMatchObject({ status: "no_data", data: null });
    expect(section.note).toMatch(/no finalized Search Console day is stored/);
  });
});

describe("buildOutcomeReport — referring domains", () => {
  const snap = (
    snapshotDate: string,
    referringDomains: number,
    backlinks: number | null = null,
  ) => ({
    snapshotDate,
    referringDomains,
    backlinks,
  });
  const report = (snapshots: ReturnType<typeof snap>[], config: unknown = {}) => {
    const input = emptyInput(config);
    input.referringDomains = { target: "quantumaipartners.com", snapshots };
    return buildOutcomeReport(input);
  };

  it("measures the change from the last snapshot before the period", () => {
    const r = report([snap("2026-11-15", 14), snap("2026-11-01", 9), snap("2026-11-08", 11, 30)]);
    expect(r.referringDomains).toMatchObject({
      status: "ok",
      data: {
        referringDomains: 14,
        backlinks: null,
        snapshotDate: "2026-11-15",
        start: { snapshotDate: "2026-11-08" },
        change: 3,
      },
    });
    expect(r.referringDomains.data?.history.map((h) => h.referringDomains)).toEqual([9, 11, 14]);
    const md = renderOutcomeReportMarkdown(r);
    expect(md).toContain("14 referring domains on 2026-11-15 (+3 since 2026-11-08).");
    expect(md).toContain("| 2026-11-15 | 14 | — |");
  });

  it("claims no change from a single snapshot", () => {
    const r = report([snap("2026-11-15", 14)]);
    expect(r.referringDomains.data).toMatchObject({ start: null, change: null });
    expect(renderOutcomeReportMarkdown(r)).toContain("(no earlier snapshot)");
  });

  it("does not present an old snapshot as this period's", () => {
    const on = { discoverability: { capabilities: { referring_domains: true } } };
    const section = report([snap("2026-11-01", 9)], on).referringDomains;
    expect(section).toMatchObject({ status: "no_data", data: null });
    expect(section.note).toMatch(/last one 2026-11-01/);
    expect(report([]).referringDomains.note).toMatch(/not switched on/);
  });
});

describe("buildOutcomeReport — no data yet", () => {
  it("marks every section no_data with a reason and no fabricated numbers", () => {
    const report = buildOutcomeReport(emptyInput());
    for (const section of [
      report.rankings,
      report.coreWebVitals,
      report.aiCitations,
      report.searchConsole,
      report.referringDomains,
      report.leads,
      report.engagement,
      report.links,
      report.changes,
      report.spend,
    ]) {
      expect(section.status).toBe("no_data");
      expect(section.data).toBeNull();
      expect(section.note).toMatch(/No data yet|No LLM usage/);
      expect(section.source.length).toBeGreaterThan(0);
    }
    expect(report.client.canonicalClientId).toBeNull();
    const md = renderOutcomeReportMarkdown(report);
    expect(md).not.toMatch(/\| \d/);
    expect(md).toContain(
      "> No data yet: no Core Web Vitals measurement was stored for this period.",
    );
  });

  it("still lists tracked keywords, each as no data yet", () => {
    const report = buildOutcomeReport(
      emptyInput({ targetKeywords: [{ keyword: "ai consulting", priority: "high" }] }),
    );
    expect(report.rankings.status).toBe("no_data");
    expect(report.rankings.data?.keywords).toEqual([
      expect.objectContaining({
        keyword: "ai consulting",
        status: "no_data",
        position: null,
        delta: null,
      }),
    ]);
  });
});

describe("previousWeekPeriod", () => {
  it("returns the closed Monday-to-Monday UTC week", () => {
    expect(previousWeekPeriod(d("2026-11-16T07:00:00Z"))).toEqual({ from, to });
    expect(previousWeekPeriod(d("2026-11-22T23:59:59Z"))).toEqual({ from, to });
  });
});

describe("rankings of a client measured in several markets", () => {
  const row = (location: string, primaryMarket: boolean, position: number, at: string) => ({
    keyword: "ai consulting",
    position,
    url: null,
    device: "desktop",
    marketKey: `${location.toLowerCase()}|english|desktop`,
    locationName: location,
    primaryMarket,
    checkedAt: d(at),
  });
  const TN = "Tennessee,United States";
  const KY = "Kentucky,United States";

  it("compares each market with itself and headlines the primary one", () => {
    const input = emptyInput({ targetKeywords: [{ keyword: "ai consulting", priority: "high" }] });
    input.rankingsBefore = [
      row(TN, true, 8, "2026-11-07T06:00:00Z"),
      row(KY, false, 40, "2026-11-08T06:00:00Z"),
    ];
    input.rankings = [
      row(TN, true, 6, "2026-11-10T06:00:00Z"),
      row(KY, false, 45, "2026-11-12T06:00:00Z"),
    ];
    const report = buildOutcomeReport(input);
    expect(report.rankings.data).toMatchObject({
      location: TN,
      summary: { withData: 1, improved: 1, declined: 0 },
      keywords: [{ position: 6, startPosition: 8, delta: 2, observations: 1 }],
      otherMarkets: [{ location: KY, keywords: [{ position: 45, startPosition: 40, delta: -5 }] }],
    });
    const text = renderOutcomeReportMarkdown(report);
    expect(text).toContain("Searched from Tennessee: 1/1 keywords checked");
    expect(text).toContain("Searched from Kentucky:");
  });

  it("starts a new series when the client's market changes, instead of reporting a drop", () => {
    const input = emptyInput();
    input.rankingsBefore = [
      { ...row(TN, true, 3, "2026-11-08T06:00:00Z"), marketKey: null, locationName: null },
    ];
    input.rankings = [row(TN, true, 30, "2026-11-10T06:00:00Z")];
    expect(buildOutcomeReport(input).rankings.data?.keywords).toMatchObject([
      { position: 30, startPosition: 30, delta: 0 },
    ]);
  });
});
