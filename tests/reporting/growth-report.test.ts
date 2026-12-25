/* L9_META
 * layer: test
 * role: reporting_unit_test
 * status: active
 */

/** The report never turns one kind of number into another (ADR-0028). */

import { describe, expect, it } from "vitest";
import type { EngagementRow } from "../../src/modules/behavior-intelligence/engagement-summary.js";
import {
  buildGrowthSections,
  type GrowthInput,
  type LinkObservation,
} from "../../src/reporting/growth-report.js";
import { renderOutcomeEmail } from "../../src/reporting/outcome-email.js";
import {
  buildOutcomeReport,
  type OutcomeReportInput,
  renderOutcomeReportMarkdown,
} from "../../src/reporting/outcome-report.js";

const period = { from: new Date("2026-12-14T00:00:00Z"), to: new Date("2026-12-21T00:00:00Z") };
const at = (day: number) => new Date(Date.UTC(2026, 11, day));

const row = (over: Partial<EngagementRow> = {}): EngagementRow => ({
  pagePath: "/roofing",
  avgTimeOnPage: null,
  avgScrollDepth: null,
  bounceRate: null,
  exitRate: 0.5,
  totalPageviews: 40,
  period: "2026-12-15",
  measuredOn: "2026-12-15",
  sessions: 30,
  exits: 15,
  exitsAfterAction: 5,
  ctaClicks: 6,
  formAttempts: 2,
  landings: [
    { channel: "Organic Search", device: "Mobile", sessions: 20, acted: 3 },
    { channel: null, device: "Desktop", sessions: 5, acted: 0 },
  ],
  computedAt: at(16),
  ...over,
});
const link = (over: Partial<LinkObservation> = {}): LinkObservation => ({
  site: "a.example",
  page: "https://a.example/x",
  targetPage: "/roofing",
  status: "outreach_queued",
  state: "live",
  rel: ["nofollow"],
  firstSeen: at(15),
  lastSeen: at(16),
  checkedAt: at(16),
  draftedAt: at(14),
  ...over,
});
const input = (over: Partial<GrowthInput> = {}): GrowthInput => ({
  period,
  engagement: {
    rows: [row()],
    coverage: [{ measuredOn: "2026-12-15", truncated: false }],
    days: 7,
  },
  links: [link()],
  changes: {
    waitingForApproval: 2,
    waitingForRelease: 1,
    releasedInPeriod: 0,
    measuring: 1,
    verdicts: [],
  },
  leadAttempts: { status: "ok", attempts: 2, pageviews: 40, host: "a" },
  ...over,
});
const report = (growth: GrowthInput) => {
  const { leadAttempts, engagement, links, changes } = growth;
  const base: OutcomeReportInput = {
    client: { id: "c", name: "<b>Acme</b>", domain: "acme.example", config: {} },
    period,
    generatedAt: at(21),
    rankings: [],
    rankingsBefore: [],
    vitals: [],
    vitalsBefore: [],
    citations: [],
    llmUsage: [],
    leadAttempts,
    searchConsole: { property: "p", totals: [], topPages: [], topQueries: [] },
    referringDomains: { target: "acme.example", snapshots: [] },
    growth: { engagement, links, changes },
  };
  return buildOutcomeReport(base);
};
const step = (growth: GrowthInput, name: string) =>
  buildGrowthSections(growth).funnel.data?.steps.find((s) => s.step === name);

describe("the funnel", () => {
  it("counts visits, actions and attempts apart, and lists what nobody here can read", () => {
    const steps = buildGrowthSections(input()).funnel.data?.steps.map((s) => [
      s.step,
      s.status,
      s.value,
    ]);
    expect(steps).toEqual([
      ["visits", "observed", 25],
      ["visits_with_action", "observed", 3],
      ["cta_clicks", "observed", 6],
      ["form_attempts", "observed", 2],
      ["confirmed_leads", "not_connected", null],
      ["qualified_leads", "not_connected", null],
      ["revenue", "not_connected", null],
    ]);
  });

  it("never shows an unread week as a week without visitors", () => {
    const unread = input({
      engagement: { rows: [], coverage: [], days: 7 },
      leadAttempts: { status: "no_data", reason: "query_failed" },
    });
    expect(step(unread, "visits")).toMatchObject({ status: "no_data", value: null });
    expect(step(unread, "form_attempts")).toMatchObject({ status: "no_data", value: null });
    // A day read and empty is a real zero.
    const quiet = input({
      engagement: { rows: [], coverage: [{ measuredOn: "2026-12-15", truncated: false }], days: 7 },
    });
    expect(step(quiet, "visits")).toMatchObject({ status: "observed", value: 0 });
  });
});

describe("engagement", () => {
  it("adds channels and devices up and says how much was read", () => {
    const { data, note } = buildGrowthSections(
      input({
        engagement: {
          rows: [row(), row({ measuredOn: "2026-12-16" })],
          coverage: [
            { measuredOn: "2026-12-15", truncated: true },
            { measuredOn: "2026-12-16", truncated: false },
          ],
          days: 7,
        },
      }),
    ).engagement;
    expect(note).toContain("2 of 7 days were read. 1 of them had more pages");
    expect(data?.channels).toEqual([
      { channel: "Organic Search", device: null, sessions: 40, acted: 6 },
      { channel: null, device: null, sessions: 10, acted: 0 },
    ]);
    expect(data?.devices[0]).toMatchObject({ device: "Mobile", sessions: 40 });
  });
});

describe("links", () => {
  const links = (...items: LinkObservation[]) => buildGrowthSections(input({ links: items })).links;

  it("counts a link that was seen, and never a draft", () => {
    expect(
      links(link({ state: null, checkedAt: null, firstSeen: null, lastSeen: null })).status,
    ).toBe("no_data");
    expect(links(link({ state: "missing", firstSeen: null })).data).toMatchObject({
      live: 0,
      newInPeriod: 0,
      draftsPrepared: 1,
    });
  });

  it("does not call a site that already linked a new link", () => {
    expect(
      links(link(), link({ status: "existing_link" }), link({ firstSeen: at(1) })).data,
    ).toMatchObject({ live: 3, newInPeriod: 1 });
  });

  it("counts lost and unreadable apart", () => {
    expect(links(link({ state: "lost" }), link({ state: "unverifiable" })).data).toMatchObject({
      live: 0,
      lost: 1,
      unverifiable: 1,
    });
  });
});

describe("the texts", () => {
  const verdicts = [
    {
      metric: "page_search_ctr",
      entity: "/roofing",
      verdict: "inconclusive",
      learnings: "cannot | be credited",
      releasedAt: at(1),
      measuredTo: at(20),
      samples: [12, 27] as const,
    },
  ];
  const full = report(
    input({
      changes: {
        waitingForApproval: 2,
        waitingForRelease: 1,
        releasedInPeriod: 0,
        measuring: 0,
        verdicts,
      },
    }),
  );

  it("say in the report what a verdict is, and keep strangers' text in its cell", () => {
    const md = renderOutcomeReportMarkdown(full);
    expect(md).toContain("| Confirmed leads | not connected |");
    expect(md).toContain("It is not proof that the release caused the difference");
    expect(md).toContain("cannot \\| be credited");
    expect(md).toContain("none sent by SEO-Bot");
  });

  it("say in the e-mail only what the report holds, and list what was not measured", () => {
    const html = renderOutcomeEmail(full);
    expect(html).toContain("&lt;b&gt;Acme&lt;/b&gt;");
    expect(html).not.toContain("<b>Acme");
    expect(html).toContain("2 proposals wait for your approval");
    expect(html).toContain("Confirmed leads: not connected");
    expect(html.slice(html.indexOf("Not measured"))).toContain("Keyword rankings");
    expect(html).not.toMatch(/\bwin(s|ning)?\b/i);
  });

  it("render a snapshot stored before these sections existed", () => {
    const { engagement: _e, funnel: _f, links: _l, changes: _c, ...old } = full;
    expect(renderOutcomeReportMarkdown(old as typeof full)).toContain("# SEO outcome report");
  });
});
