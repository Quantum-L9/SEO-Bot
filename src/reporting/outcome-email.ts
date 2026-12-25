/* L9_META
 * layer: reporting
 * role: client_outcome_email
 * status: active
 * version: 1.0.0
 */

/**
 * The weekly e-mail to the operator: the outcome report's figures and nothing else.
 *
 * A model used to write it from ten ranking rows and was asked for "wins", so it could
 * claim one that no number showed. Now every sentence is a figure of the report, and
 * what could not be measured is a list of its own.
 */

import { escapeHtml as esc } from "../core/html.js";
import { FUNNEL_LABELS, funnelValue } from "./growth-report.js";
import type { OutcomeReport, ReportSection } from "./outcome-report.js";

const SECTIONS: ReadonlyArray<[keyof OutcomeReport, string]> = [
  ["rankings", "Keyword rankings"],
  ["searchConsole", "Google Search"],
  ["engagement", "What visitors did"],
  ["funnel", "From visit to lead"],
  ["links", "Links from other sites"],
  ["changes", "Changes and what they did"],
  ["aiCitations", "AI answer engines"],
  ["coreWebVitals", "Core Web Vitals"],
  ["referringDomains", "Referring domains"],
];

const list = (items: readonly string[]) =>
  items.length === 0 ? "" : `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;

function facts(report: OutcomeReport): Partial<Record<keyof OutcomeReport, string>> {
  const { rankings, searchConsole, engagement, funnel, links, changes, aiCitations } = report;
  const out: Partial<Record<keyof OutcomeReport, string>> = {};
  if (rankings.status === "ok" && rankings.data) {
    const s = rankings.data.summary;
    out.rankings = `<p>${s.withData} of ${s.keywords} keywords checked: ${s.improved} up, ${s.declined} down, ${s.unchanged} unchanged.</p>`;
  }
  if (searchConsole.data) {
    const { current, previous } = searchConsole.data;
    out.searchConsole = `<p>${current.clicks} clicks and ${current.impressions} impressions, ${current.from} to ${current.to}${
      previous ? ` (${previous.clicks} and ${previous.impressions} in the days before)` : ""
    }.</p>`;
  }
  if (engagement.data) {
    const { pageviews, daysRead, days, channels } = engagement.data;
    out.engagement = `<p>${pageviews} pageviews on ${daysRead} of ${days} days read.</p>${list(
      channels
        .slice(0, 5)
        .map(
          (c) => `${esc(c.channel ?? "unknown")}: ${c.sessions} visits, ${c.acted} with an action`,
        ),
    )}`;
  }
  if (funnel.status === "ok" && funnel.data) {
    out.funnel = list(
      funnel.data.steps.map((step) => `${FUNNEL_LABELS[step.step]}: ${esc(funnelValue(step))}`),
    );
  }
  if (links.data) {
    const l = links.data;
    out.links = `<p>${l.live} live links seen, ${l.newInPeriod} new, ${l.lost} lost. ${l.draftsPrepared} drafts prepared, none sent.</p>`;
  }
  if (changes.data) {
    const c = changes.data;
    out.changes = `<p>${c.waitingForApproval} proposals wait for your approval and ${c.waitingForRelease} for a release. ${c.releasedInPeriod} released, ${c.measuring} being measured.</p>${list(
      c.verdicts.map((v) => `<strong>${esc(v.verdict)}</strong>: ${esc(v.learnings)}`),
    )}`;
  }
  if (aiCitations.data) {
    out.aiCitations = `<p>Cited in ${aiCitations.data.cited} of ${aiCitations.data.checks} checks.</p>`;
  }
  return out;
}

export function renderOutcomeEmail(report: OutcomeReport): string {
  const known = facts(report);
  const shown = SECTIONS.flatMap(([key, title]) =>
    known[key] === undefined ? [] : [`<h3>${esc(title)}</h3>${known[key]}`],
  );
  const missing = SECTIONS.flatMap(([key, title]) => {
    const section = report[key] as ReportSection<unknown>;
    return section.status === "no_data"
      ? [`<strong>${esc(title)}</strong>: ${esc(section.note ?? "no data")}`]
      : [];
  });
  const day = (iso: string) => iso.slice(0, 10);
  return [
    `<h2>${esc(report.client.name)} (${esc(report.client.domain)})</h2>`,
    `<p>Week from ${day(report.period.from)} to ${day(report.period.to)} (UTC, end day not included).</p>`,
    ...shown,
    ...(missing.length > 0 ? ["<h3>Not measured</h3>", list(missing)] : []),
  ].join("\n");
}
