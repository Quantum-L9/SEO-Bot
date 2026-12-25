/* L9_META
 * layer: reporting
 * role: client_growth_report
 * status: active
 * version: 1.0.0
 */

/**
 * The parts of the outcome report that say what visitors did, which links exist, and
 * whether released changes worked (ADR-0028). Pure.
 *
 * Three kinds of number are kept apart, because each is easily read as the next one:
 * what a browser saw, what a person confirmed, and what a business earned. SEO-Bot reads
 * the first only. The others are listed as not connected, with who holds them. They are
 * never shown as 0.
 */

import type { LandingSegment } from "../modules/behavior-intelligence/engagement-store.js";
import {
  type EngagementRow,
  mergeSegments,
  type PageSummary,
  summarizeEngagement,
} from "../modules/behavior-intelligence/engagement-summary.js";
import type { LeadAttemptsReading } from "../modules/behavior-intelligence/lead-attempts.js";
import type { ReportSection } from "./outcome-report.js";

// ─── Input ───────────────────────────────────────────────────────────────────

export interface EngagementObservations {
  /** Rows of the period's days. */
  readonly rows: readonly EngagementRow[];
  /** The days that were read, and whether each was cut at its row limit. */
  readonly coverage: ReadonlyArray<{ measuredOn: string; truncated: boolean }>;
  /** Days in the period. */
  readonly days: number;
}

export interface LinkObservation {
  readonly site: string;
  readonly page: string;
  readonly targetPage: string | null;
  readonly status: string;
  readonly state: string | null;
  readonly rel: readonly string[];
  readonly firstSeen: Date | null;
  readonly lastSeen: Date | null;
  readonly checkedAt: Date | null;
  readonly draftedAt: Date | null;
}

export interface VerdictObservation {
  readonly metric: string;
  readonly entity: string;
  readonly verdict: string;
  readonly learnings: string;
  readonly releasedAt: Date;
  readonly measuredTo: Date;
  readonly samples: readonly [number, number] | null;
}

export interface ChangeObservations {
  readonly waitingForApproval: number;
  readonly waitingForRelease: number;
  readonly releasedInPeriod: number;
  readonly measuring: number;
  /** Windows that closed in the four weeks up to the end of the period. */
  readonly verdicts: readonly VerdictObservation[];
}

export interface GrowthInput {
  readonly period: { from: Date; to: Date };
  readonly engagement: EngagementObservations;
  readonly links: readonly LinkObservation[];
  readonly changes: ChangeObservations;
  readonly leadAttempts: LeadAttemptsReading;
}

// ─── Output ──────────────────────────────────────────────────────────────────

export interface EngagementOutcome {
  readonly daysRead: number;
  readonly days: number;
  readonly pageviews: number;
  readonly pages: ReadonlyArray<Omit<PageSummary, "landings">>;
  readonly channels: readonly LandingSegment[];
  readonly devices: readonly LandingSegment[];
}

export type FunnelStepName =
  | "visits"
  | "visits_with_action"
  | "cta_clicks"
  | "form_attempts"
  | "confirmed_leads"
  | "qualified_leads"
  | "revenue";

export interface FunnelStep {
  readonly step: FunnelStepName;
  /** `observed` in a browser, `no_data` when nothing was read, `not_connected` otherwise. */
  readonly status: "observed" | "no_data" | "not_connected";
  /** Null unless observed. */
  readonly value: number | null;
  readonly note: string;
}

export interface LinksOutcome {
  /** Prospects by what was seen on their page. Null state: never read. */
  readonly live: number;
  readonly newInPeriod: number;
  readonly lost: number;
  readonly wrongTarget: number;
  readonly unverifiable: number;
  readonly draftsPrepared: number;
  readonly examples: ReadonlyArray<{
    site: string;
    page: string;
    targetPage: string | null;
    rel: readonly string[];
    firstSeen: string;
    lastSeen: string;
  }>;
}

export interface ChangesOutcome extends Omit<ChangeObservations, "verdicts"> {
  readonly verdicts: ReadonlyArray<{
    metric: string;
    entity: string;
    verdict: string;
    learnings: string;
    releasedOn: string;
    measuredTo: string;
    samples: readonly [number, number] | null;
  }>;
}

export interface GrowthSections {
  engagement: ReportSection<EngagementOutcome>;
  funnel: ReportSection<{ steps: FunnelStep[] }>;
  links: ReportSection<LinksOutcome>;
  changes: ReportSection<ChangesOutcome>;
}

const TOP_PAGES = 10;
const EXAMPLES = 10;
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

function engagementSection({ engagement }: GrowthInput): GrowthSections["engagement"] {
  const source =
    "PostHog, one complete UTC day at a time (page_engagement; job behavior:pull-engagement)";
  const { rows, coverage, days } = engagement;
  if (coverage.length === 0) {
    return {
      source,
      status: "no_data",
      note: "No data yet: no day of this period was read. That is not the same as no visitors.",
      data: null,
    };
  }
  const pages = summarizeEngagement(rows);
  const landings = pages.flatMap((page) => page.landings);
  const cut = coverage.filter((day) => day.truncated).length;
  return {
    source,
    status: "ok",
    note:
      `${coverage.length} of ${days} days were read.` +
      (cut > 0 ? ` ${cut} of them had more pages than are read; the quietest are missing.` : "") +
      " Visitors who block analytics are not counted. A visit is listed under the channel and" +
      " device it started with.",
    data: {
      daysRead: coverage.length,
      days,
      pageviews: pages.reduce((sum, page) => sum + page.pageviews, 0),
      pages: pages.slice(0, TOP_PAGES).map(({ landings: _landings, ...page }) => page),
      channels: mergeSegments(landings, ({ channel }) => ({ channel, device: null })),
      devices: mergeSegments(landings, ({ device }) => ({ channel: null, device })),
    },
  };
}

/** What nobody here can read, and who can. */
const NOT_CONNECTED: ReadonlyArray<[FunnelStepName, string]> = [
  ["confirmed_leads", "Not connected. The form provider or CRM holds them; SEO-Bot reads neither."],
  ["qualified_leads", "Not connected. The CRM holds them."],
  ["revenue", "Not connected. The CRM or accounts hold it."],
];

function funnelSection(input: GrowthInput): GrowthSections["funnel"] {
  const { rows, coverage } = input.engagement;
  const read = coverage.length > 0;
  const pages = summarizeEngagement(rows);
  const landings = pages.flatMap((page) => page.landings);
  const sum = (values: Array<number | null>) =>
    values.reduce<number>((total, value) => total + (value ?? 0), 0);
  const observed = (step: FunnelStepName, value: number, note: string): FunnelStep =>
    read
      ? { step, status: "observed", value, note }
      : { step, status: "no_data", value: null, note: "No day of this period was read." };
  const attempts = input.leadAttempts;
  return {
    source: "PostHog events sent by the site, and nothing after them",
    status: read || attempts.status === "ok" ? "ok" : "no_data",
    note:
      `${read || attempts.status === "ok" ? "" : "No data yet: nothing was read for this period. "}` +
      "Each step is counted on its own. None is a share of the one before, and none of them is a lead" +
      " until the form provider or CRM says so.",
    data: {
      steps: [
        observed(
          "visits",
          sum(landings.map((segment) => segment.sessions)),
          "Visits that started in the period.",
        ),
        observed(
          "visits_with_action",
          sum(landings.map((segment) => segment.acted)),
          "Of those, visits with a CTA click or a form attempt.",
        ),
        observed(
          "cta_clicks",
          sum(pages.map((page) => page.ctaClicks)),
          "Clicks, not visits. A click on a form's submit button counts here as well.",
        ),
        attempts.status === "ok"
          ? {
              step: "form_attempts",
              status: "observed",
              value: attempts.attempts,
              note: "Submits the browser saw. Forms inside another site's frame are not seen.",
            }
          : {
              step: "form_attempts",
              status: "no_data",
              value: null,
              note: `Not read (${attempts.reason}).`,
            },
        ...NOT_CONNECTED.map(
          ([step, note]): FunnelStep => ({ step, status: "not_connected", value: null, note }),
        ),
      ],
    },
  };
}

function linksSection({ links, period }: GrowthInput): GrowthSections["links"] {
  const source =
    "Pages of other sites, read for a link to the client (link_prospects; job links:discover-prospects)";
  const within = (date: Date | null) => date !== null && date >= period.from && date < period.to;
  const read = links.filter((link) => link.checkedAt !== null);
  const draftsPrepared = links.filter((link) => within(link.draftedAt)).length;
  if (read.length === 0) {
    return {
      source,
      status: "no_data",
      note: "No data yet: no page of another site has been read for this client.",
      data: null,
    };
  }
  const live = read.filter((link) => link.state === "live");
  const inState = (state: string) => read.filter((link) => link.state === state).length;
  return {
    source,
    status: "ok",
    note:
      `${read.length} pages were read. A link counts only when it was on the page. A prepared draft is` +
      " not a sent mail, and neither is a link. Links nobody here knows of are not listed.",
    data: {
      live: live.length,
      // A site that already linked when it was found is not new.
      newInPeriod: live.filter((l) => l.status !== "existing_link" && within(l.firstSeen)).length,
      lost: inState("lost"),
      wrongTarget: inState("wrong_target"),
      unverifiable: inState("unverifiable"),
      draftsPrepared,
      examples: live
        .flatMap((link) => (link.firstSeen && link.lastSeen ? [{ link, at: link.firstSeen }] : []))
        .sort((a, b) => b.at.getTime() - a.at.getTime() || a.link.site.localeCompare(b.link.site))
        .slice(0, EXAMPLES)
        .map(({ link }) => ({
          site: link.site,
          page: link.page,
          targetPage: link.targetPage,
          rel: link.rel,
          firstSeen: isoDay(link.firstSeen as Date),
          lastSeen: isoDay(link.lastSeen as Date),
        })),
    },
  };
}

function changesSection({ changes }: GrowthInput): GrowthSections["changes"] {
  const source = "action_log and intelligence_experiments";
  const { verdicts, ...counts } = changes;
  const anything = verdicts.length + Object.values(counts).reduce((a, b) => a + b, 0) > 0;
  if (!anything) {
    return {
      source,
      status: "no_data",
      note: "No data yet: no change has been proposed, released or measured for this client.",
      data: null,
    };
  }
  return {
    source,
    status: "ok",
    note:
      "A verdict compares the days before a release with the days after it. It is not proof that the" +
      " release caused the difference. Inconclusive means that the numbers do not allow a verdict.",
    data: {
      ...counts,
      verdicts: verdicts.map(({ releasedAt, measuredTo, ...verdict }) => ({
        ...verdict,
        releasedOn: isoDay(releasedAt),
        measuredTo: isoDay(measuredTo),
      })),
    },
  };
}

export function buildGrowthSections(input: GrowthInput): GrowthSections {
  return {
    engagement: engagementSection(input),
    funnel: funnelSection(input),
    links: linksSection(input),
    changes: changesSection(input),
  };
}

// ─── Text ────────────────────────────────────────────────────────────────────

/** Text of strangers kept inside its table cell. */
const cellText = (value: string) =>
  value.replace(/\s+/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
const cell = (value: number | null, digits = 0) => (value === null ? "—" : value.toFixed(digits));
const share = (value: number | null) => (value === null ? "—" : `${(value * 100).toFixed(0)}%`);

export const FUNNEL_LABELS: Readonly<Record<FunnelStepName, string>> = {
  visits: "Visits",
  visits_with_action: "Visits with an action",
  cta_clicks: "CTA clicks",
  form_attempts: "Form attempts",
  confirmed_leads: "Confirmed leads",
  qualified_leads: "Qualified leads",
  revenue: "Revenue",
};
const STEP_STATUS = { observed: "", no_data: "no data", not_connected: "not connected" } as const;
export const funnelValue = (step: FunnelStep): string =>
  step.value === null ? STEP_STATUS[step.status] : String(step.value);

export function engagementLines(data: EngagementOutcome): string[] {
  const segments = (title: string, rows: readonly LandingSegment[], of: "channel" | "device") =>
    rows.length === 0
      ? []
      : [
          `| ${title} | Visits | With a CTA click or form attempt |`,
          "|---|---|---|",
          ...rows.map((r) => `| ${cellText(r[of] ?? "unknown")} | ${r.sessions} | ${r.acted} |`),
          "",
        ];
  return [
    `${data.pageviews} pageviews.`,
    "",
    ...(data.pages.length === 0
      ? []
      : [
          "| Page | Views | Visits | Left here without an action | CTA clicks | Form attempts |",
          "|---|---|---|---|---|---|",
          ...data.pages.map(
            (p) =>
              `| ${cellText(p.pagePath)} | ${p.pageviews} | ${cell(p.sessions)} | ${share(p.exitRateWithoutAction)} | ${cell(p.ctaClicks)} | ${cell(p.formAttempts)} |`,
          ),
          "",
        ]),
    ...segments("Channel", data.channels, "channel"),
    ...segments("Device", data.devices, "device"),
  ];
}

export function funnelLines({ steps }: { steps: readonly FunnelStep[] }): string[] {
  return [
    "| Step | Count | What it is |",
    "|---|---|---|",
    ...steps.map((step) => `| ${FUNNEL_LABELS[step.step]} | ${funnelValue(step)} | ${step.note} |`),
    "",
  ];
}

export function linkLines(data: LinksOutcome): string[] {
  return [
    `${data.live} live links seen, ${data.newInPeriod} of them new. ${data.lost} lost, ` +
      `${data.wrongTarget} to another page than meant, ${data.unverifiable} not readable. ` +
      `${data.draftsPrepared} outreach drafts prepared, none sent by SEO-Bot.`,
    "",
    ...(data.examples.length === 0
      ? []
      : [
          "| Site | Links to | Given as | First seen | Last seen |",
          "|---|---|---|---|---|",
          ...data.examples.map(
            (l) =>
              `| ${cellText(l.site)} | ${cellText(l.targetPage ?? "any page")} | ${l.rel.join(", ") || "plain link"} | ${l.firstSeen} | ${l.lastSeen} |`,
          ),
          "",
        ]),
  ];
}

export function changeLines(data: ChangesOutcome): string[] {
  return [
    `${data.waitingForApproval} proposals wait for approval, ${data.waitingForRelease} accepted ones for a ` +
      `release. ${data.releasedInPeriod} were released in this period, ${data.measuring} are being measured.`,
    "",
    ...(data.verdicts.length === 0
      ? []
      : [
          "| Released | Judged by | On | Verdict | Finding |",
          "|---|---|---|---|---|",
          ...data.verdicts.map(
            (v) =>
              `| ${v.releasedOn} | ${v.metric} | ${cellText(v.entity)} | ${v.verdict} | ${cellText(v.learnings)} |`,
          ),
          "",
        ]),
  ];
}
