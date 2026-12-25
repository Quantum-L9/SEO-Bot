/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Opportunity Scorer (ADR-0016)
 *
 * Turns a flat list of signals into ranked work.
 *
 * This is where SQL stops being a reporting convenience and becomes leverage:
 * a keyword drop, a slow page, and a lost citation are three separate module
 * findings, but when they land on the SAME page they are one problem with one
 * fix. Grouping by target is what lets the bot act on the problem instead of
 * three times on its symptoms.
 *
 * Pure and synchronous — no database, no clock, no LLM. Ranking the portfolio
 * is a deterministic calculation, and a deterministic calculation is one that can
 * be tested, explained to an operator, and reproduced from the stored evidence.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { describeLandingSignal } from "./behavior-signal.js";
import { describeLinkEdit } from "./internal-link-signal.js";
import { describeResourceGap } from "./link-signal.js";
import { describeSearchSignal } from "./search-signal.js";
import {
  type OpportunityType,
  opportunityFingerprint,
  type ScoredOpportunity,
  SEVERITY_RANK,
  type SignalCandidate,
  type SignalType,
} from "./types.js";

/**
 * Static cost/benefit shape per opportunity type.
 *
 * `impact` and `effort` are on a 0..10 scale; `risk` is 0..10 where higher means
 * more chance of making things worse. These are deliberately hand-set constants
 * rather than model output: the ranking must be stable and explicable, and a
 * number an LLM invented cannot be either.
 */
interface OpportunityShape {
  readonly impact: number;
  readonly effort: number;
  readonly risk: number;
  readonly title: string;
  readonly describe: (signals: readonly SignalCandidate[], target: string | null) => string;
}

const OPPORTUNITY_SHAPES: Readonly<Record<OpportunityType, OpportunityShape>> = {
  keyword_drop_plus_page_experience: {
    impact: 9,
    effort: 4,
    risk: 2,
    title: "Ranking loss on a page with poor experience",
    describe: (signals, target) =>
      `A keyword lost ground while ${target ?? "the target page"} also shows poor engagement and ` +
      `Core Web Vitals. Treat the page, not the keyword: ${describeSignals(signals)}.`,
  },
  serp_and_answer_engine_loss: {
    impact: 8,
    effort: 5,
    risk: 2,
    title: "Losing both classic search and answer engines",
    describe: (signals, target) =>
      `${target ?? "This target"} is losing organic position and answer-engine citations at the ` +
      `same time, which usually means a competitor's content now answers the query better: ` +
      `${describeSignals(signals)}.`,
  },
  keyword_recovery: {
    impact: 6,
    effort: 3,
    risk: 2,
    title: "Keyword ranking recovery",
    describe: (signals, target) =>
      `${target ?? "A tracked keyword"} dropped without an accompanying experience or citation ` +
      `signal: ${describeSignals(signals)}.`,
  },
  page_experience_repair: {
    impact: 6,
    effort: 3,
    risk: 1,
    title: "Page experience repair",
    describe: (signals, target) =>
      `${target ?? "A page"} combines high exit rate with slow loading; visitors are arriving and ` +
      `leaving: ${describeSignals(signals)}.`,
  },
  performance_regression: {
    impact: 5,
    effort: 3,
    risk: 1,
    title: "Core Web Vitals below standard",
    describe: (signals, target) =>
      `${target ?? "A page"} is slower or less stable than it should be. ` +
      signals.map(describeVital).filter(Boolean).join(" "),
  },
  answer_engine_gap: {
    impact: 6,
    effort: 4,
    risk: 1,
    title: "Answer-engine citation gap",
    describe: (signals, target) =>
      `Citation rate is falling or a competitor is being cited instead on ` +
      `${target ?? "this platform"}: ${describeSignals(signals)}.`,
  },
  link_outreach_batch: {
    impact: 5,
    effort: 2,
    risk: 3,
    title: "High-authority prospects awaiting outreach",
    describe: (signals) =>
      `Discovered prospects meet the authority bar and have not been contacted: ` +
      `${describeSignals(signals)}.`,
  },
  internal_link_repair: {
    impact: 5,
    effort: 2,
    risk: 1,
    title: "Internal link to repair",
    describe: (signals, target) =>
      `On ${target ?? "this page"}: ${signals.map((signal) => describeLinkEdit(signal.evidence)).join("; ")}.`,
  },
  budget_review: {
    impact: 4,
    effort: 1,
    risk: 1,
    title: "LLM budget pressure",
    describe: (signals) => `Token spend is approaching its cap: ${describeSignals(signals)}.`,
  },
  pipeline_repair: {
    impact: 7,
    effort: 2,
    risk: 1,
    title: "Repeated job failures",
    describe: (signals) =>
      `A scheduled job has failed repeatedly, so the data behind every other decision for this ` +
      `client may be stale: ${describeSignals(signals)}.`,
  },
  service_area_visibility: {
    impact: 6,
    effort: 3,
    risk: 2,
    title: "Weak visibility in a declared service area",
    describe: (signals, target) =>
      `${target ?? "A page"} stays hard to find in places the client declared it serves. Improve ` +
      `this page with facts about serving them that the business can confirm. Do not add a page ` +
      `per place, and do not name an office that was not declared. ${describePlaces(signals)} ` +
      `Observed: ${describeSignals(signals)}.`,
  },
  keyword_page_mismatch: {
    impact: 6,
    effort: 3,
    risk: 2,
    title: "Another page ranks for a declared keyword",
    describe: (signals, target) =>
      `Search results keep showing another page than ${target ?? "the declared page"} for its ` +
      `keyword. Make the declared page the better answer, or declare the page that ranks: ` +
      `${signals
        .filter((signal) => signal.signalType === "ranking_page_mismatch")
        .map((signal) => `${signal.entityId} ranks with ${String(signal.evidence.ranking_page)}`)
        .join("; ")}.`,
  },
  search_snippet_improvement: {
    impact: 5,
    effort: 1,
    risk: 1,
    title: "Seen in Google, rarely clicked",
    describe: (signals, target) =>
      `${target ?? "A page"}: rewrite the title and description so they say what the page answers. ` +
      `Do not promise what the page does not hold. ${signals.map(describeSearchSignal).join(" ")}`,
  },
  search_page_improvement: {
    impact: 6,
    effort: 3,
    risk: 2,
    title: "Page with search demand it does not win",
    describe: (signals, target) =>
      `${target ?? "A page"}: answer the search better with facts the business can confirm. ` +
      `${signals.map(describeSearchSignal).join(" ")}`,
  },
  linkable_resource: {
    impact: 6,
    effort: 4,
    risk: 1,
    title: "No page worth linking to on a subject editors link to",
    describe: (signals) => signals.map(describeResourceGap).join(" "),
  },
  landing_action_improvement: {
    impact: 6,
    effort: 2,
    risk: 2,
    title: "Visitors from Google arrive and do nothing",
    describe: (signals, target) =>
      `${target ?? "A page"}: give these visitors a clear next step that fits what they came for. ` +
      `${signals.map(describeLandingSignal).join(" ")}`,
  },
  geographic_claim_review: {
    impact: 5,
    effort: 1,
    risk: 1,
    title: "Keywords name states the client does not declare",
    describe: (signals) =>
      `Tracked keywords promise service in states outside the declared service area. Declare the ` +
      `state if it is served, or drop the keyword: ${signals
        .map((signal) => `"${signal.entityId}"`)
        .join(", ")}.`,
  },
};

/** The places the signals are about, and who is listed there instead. */
function describePlaces(signals: readonly SignalCandidate[]): string {
  const values = (key: string) => [
    ...new Set(
      signals
        .flatMap((signal) => signal.evidence[key])
        .filter((v): v is string => typeof v === "string"),
    ),
  ];
  const rivals = values("competitors").slice(0, 5);
  return (
    `Places: ${values("place").join("; ")}.` +
    (rivals.length > 0 ? ` Listed there instead: ${rivals.join(", ")}.` : "")
  );
}

const VITAL_NAMES: Readonly<Record<string, string>> = {
  lcp: "Loading (LCP)",
  inp: "Response to input (INP)",
  cls: "Layout shift (CLS)",
};
const VITAL_SOURCES: Readonly<Record<string, string>> = {
  rum: "real visits",
  crux: "Chrome users",
  psi: "a lab test",
};

/**
 * One vitals finding in words: what was measured, on what, against which limit. The
 * operator and Website-Bot's importer see only this text, so it carries the evidence.
 */
function describeVital({ evidence: e }: SignalCandidate): string {
  const name = VITAL_NAMES[String(e.metric)];
  if (!name) return "";
  const amount = (value: unknown) =>
    e.unit === "ms"
      ? `${Math.round(Number(value))} ms`
      : String(Math.round(Number(value) * 1000) / 1000);
  const cause = (e.cause ?? {}) as Record<string, unknown>;
  const causes = [cause.resource, cause.element, cause.slowest_part].filter(Boolean);
  const isDay = (value: unknown): value is string => typeof value === "string" && value !== "";
  const days =
    isDay(e.window_start) && isDay(e.window_end)
      ? ` from ${e.window_start.slice(0, 10)} to ${e.window_end.slice(0, 10)}`
      : isDay(e.measured_at)
        ? ` on ${e.measured_at.slice(0, 10)}`
        : "";
  return (
    `${name} is ${amount(e.value)}` +
    (typeof e.previous_value === "number" ? `, up from ${amount(e.previous_value)}` : "") +
    `; good is at most ${amount(e.limit)}. Measured on ${String(e.device)} by ` +
    `${VITAL_SOURCES[String(e.source)] ?? String(e.source)}${days}` +
    (typeof e.percentile === "number" ? ` (percentile ${e.percentile})` : "") +
    `.${causes.length > 0 ? ` Browsers name as the cause: ${causes.join(", ")}.` : ""}`
  );
}

function describeSignals(signals: readonly SignalCandidate[]): string {
  return signals
    .map((signal) => `${signal.signalType} (${signal.severity}) on ${signal.entityId}`)
    .join("; ");
}

/**
 * Ordered most-specific-first. The first rule whose required signal types are
 * ALL present in the group wins, so a page carrying both a ranking drop and an
 * experience problem becomes one combined opportunity rather than two thin ones.
 */
interface GroupingRule {
  readonly opportunityType: OpportunityType;
  readonly requires: readonly SignalType[];
}

export const GROUPING_RULES: readonly GroupingRule[] = [
  {
    opportunityType: "keyword_drop_plus_page_experience",
    requires: ["keyword_drop", "high_exit_bad_lcp"],
  },
  {
    opportunityType: "serp_and_answer_engine_loss",
    requires: ["keyword_drop", "competitor_citation_gain"],
  },
  {
    opportunityType: "serp_and_answer_engine_loss",
    requires: ["keyword_drop", "citation_rate_down"],
  },
  { opportunityType: "page_experience_repair", requires: ["high_exit_bad_lcp"] },
  { opportunityType: "keyword_recovery", requires: ["keyword_drop"] },
  { opportunityType: "performance_regression", requires: ["poor_field_vitals"] },
  { opportunityType: "performance_regression", requires: ["lcp_regression"] },
  { opportunityType: "performance_regression", requires: ["inp_regression"] },
  { opportunityType: "performance_regression", requires: ["cls_regression"] },
  { opportunityType: "answer_engine_gap", requires: ["competitor_citation_gain"] },
  { opportunityType: "answer_engine_gap", requires: ["citation_rate_down"] },
  { opportunityType: "internal_link_repair", requires: ["internal_link_gap"] },
  { opportunityType: "link_outreach_batch", requires: ["prospect_high_dr_ready"] },
  { opportunityType: "pipeline_repair", requires: ["job_failure_cluster"] },
  { opportunityType: "budget_review", requires: ["llm_budget_pressure"] },
  { opportunityType: "keyword_page_mismatch", requires: ["ranking_page_mismatch"] },
  { opportunityType: "service_area_visibility", requires: ["market_visibility_gap"] },
  { opportunityType: "service_area_visibility", requires: ["local_competitor_advantage"] },
  { opportunityType: "geographic_claim_review", requires: ["undeclared_place_keyword"] },
  { opportunityType: "search_snippet_improvement", requires: ["search_ctr_gap"] },
  { opportunityType: "search_page_improvement", requires: ["search_click_decline"] },
  { opportunityType: "search_page_improvement", requires: ["search_near_page_one"] },
  { opportunityType: "linkable_resource", requires: ["link_resource_gap"] },
  { opportunityType: "landing_action_improvement", requires: ["landing_without_action"] },
];

export function classifyGroup(signals: readonly SignalCandidate[]): OpportunityType | null {
  const present = new Set(signals.map((signal) => signal.signalType));
  for (const rule of GROUPING_RULES) {
    if (rule.requires.every((required) => present.has(required))) return rule.opportunityType;
  }
  return null;
}

/** Max severity in the group, normalized to 0.25..1.0. */
export function urgencyFromSignals(signals: readonly SignalCandidate[]): number {
  if (signals.length === 0) return 0;
  const peak = Math.max(...signals.map((signal) => SEVERITY_RANK[signal.severity]));
  return peak / 4;
}

/** Mean extractor confidence, clamped into 0..1. */
export function confidenceFromSignals(signals: readonly SignalCandidate[]): number {
  if (signals.length === 0) return 0;
  const total = signals.reduce((sum, signal) => sum + signal.confidence, 0);
  return Math.min(1, Math.max(0, total / signals.length));
}

/**
 * Multiplier that places scores on a legible 0..100 band.
 *
 * The formula's raw output is small: with `impact` at most 10 and a real
 * `effort + risk` of 4..7, a strong opportunity lands near 1.5 and the whole
 * band is 0..2.5. That is not a number to set a threshold against, and getting
 * the scale wrong is not a cosmetic mistake — with a default threshold of 20 and
 * an unscaled band, EVERY actionable opportunity type sits permanently below the
 * bar and the plane observes forever without ever proposing anything. Nothing
 * fails; it just silently does nothing.
 *
 * 40 puts a strong compound case near 55, a moderate single-signal case near 25,
 * and a low-severity one near 10, so the default threshold of 20 separates them
 * as intended. `scoreCalibration` in the tests pins that relationship.
 */
export const SCORE_SCALE = 40;

/**
 * score = impact × confidence × urgency ÷ max(effort + risk, 1), scaled.
 *
 * Rounded to four decimals to match the column's numeric(10,4) precision — a
 * score that changes when it round-trips through the database is not a ranking.
 */
export function computeScore(input: {
  expectedImpact: number;
  confidence: number;
  urgency: number;
  effort: number;
  risk: number;
}): number {
  const denominator = Math.max(input.effort + input.risk, 1);
  const raw = (input.expectedImpact * input.confidence * input.urgency * SCORE_SCALE) / denominator;
  return Math.round(raw * 10_000) / 10_000;
}

/**
 * The cost/benefit shape of one opportunity type, for calibration checks.
 * Exported so a test can prove every actionable type can actually clear the
 * default threshold at a plausible severity and confidence.
 */
export function opportunityShape(opportunityType: OpportunityType): {
  impact: number;
  effort: number;
  risk: number;
} {
  const shape = OPPORTUNITY_SHAPES[opportunityType];
  return { impact: shape.impact, effort: shape.effort, risk: shape.risk };
}

/**
 * Group signals by target and score each group.
 *
 * Signals whose combination matches no rule are not dropped silently — they stay
 * in the signals table and are reported by the caller as ungrouped, because a
 * finding nobody can act on is still evidence that an extractor needs a rule.
 */
export function buildOpportunities(signals: readonly SignalCandidate[]): {
  opportunities: ScoredOpportunity[];
  ungrouped: SignalCandidate[];
} {
  const groups = new Map<string, SignalCandidate[]>();
  for (const signal of signals) {
    const key = `${signal.clientId}::${signal.groupKey}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(signal);
    else groups.set(key, [signal]);
  }

  const opportunities: ScoredOpportunity[] = [];
  const ungrouped: SignalCandidate[] = [];

  for (const [, groupSignals] of groups) {
    const opportunityType = classifyGroup(groupSignals);
    if (!opportunityType) {
      ungrouped.push(...groupSignals);
      continue;
    }

    const shape = OPPORTUNITY_SHAPES[opportunityType];
    const first = groupSignals[0];
    const urgency = urgencyFromSignals(groupSignals);
    const confidence = confidenceFromSignals(groupSignals);

    const targetUrl =
      pickEvidenceString(groupSignals, "page_path") ?? pickEvidenceString(groupSignals, "url");
    const targetKeyword =
      pickEvidenceString(groupSignals, "keyword") ??
      (groupSignals.some((signal) => signal.entityType === "keyword") ? first.entityId : null);

    opportunities.push({
      clientId: first.clientId,
      opportunityType,
      title: shape.title,
      description: shape.describe(groupSignals, targetUrl ?? targetKeyword),
      targetUrl,
      targetKeyword,
      expectedImpact: shape.impact,
      effort: shape.effort,
      risk: shape.risk,
      urgency,
      confidence,
      score: computeScore({
        expectedImpact: shape.impact,
        confidence,
        urgency,
        effort: shape.effort,
        risk: shape.risk,
      }),
      fingerprint: opportunityFingerprint(first.clientId, opportunityType, first.groupKey),
      signals: groupSignals,
      evidence: {
        group_key: first.groupKey,
        signal_types: [...new Set(groupSignals.map((signal) => signal.signalType))].sort((a, b) =>
          a.localeCompare(b),
        ),
        signal_count: groupSignals.length,
        signals: groupSignals.map((signal) => ({
          signal_type: signal.signalType,
          entity_type: signal.entityType,
          entity_id: signal.entityId,
          severity: signal.severity,
          confidence: signal.confidence,
          evidence: signal.evidence,
        })),
      },
    });
  }

  // Highest score first; ties broken by fingerprint so the ordering is total and
  // reproducible rather than dependent on Map iteration order.
  opportunities.sort((a, b) => b.score - a.score || a.fingerprint.localeCompare(b.fingerprint));
  return { opportunities, ungrouped };
}

function pickEvidenceString(signals: readonly SignalCandidate[], key: string): string | null {
  for (const signal of signals) {
    const value = signal.evidence[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}
