/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * The semantic judge's critique, in the shared `l9.judge-report/v1` shape
 * (ADR-0019; campaign 8 section 10a, operator decision D8).
 *
 * The judge's reply is a claim about the route, not a fact about it. This
 * module verifies every finding against the judged text and the contract
 * before it can count:
 *
 * - A finding is LOCATED when its quoted span occurs in the judged route (in
 *   the named section when it names one) or when it names a requirement id the
 *   contract declares. A location the judge asserted but that does not check
 *   out is not a location.
 * - A finding is EVIDENCED when it says what was observed.
 * - A finding that is not both is kept as an unsupported opinion: reported,
 *   never dropped, never counted as a located defect, and never blocking.
 * - Only a supported finding of severity critical or major can block, and only
 *   in blocking mode. An `unsupported_claim` finding never blocks: claim
 *   grounding is deterministic authority (claim-grounding.ts), and the judge
 *   only runs once the deterministic grounding has passed.
 * - A false verdict with no supported finding is inconclusive, not a failure.
 */

import { createHash } from "node:crypto";
import {
  assertJudgeReport,
  canonicalJson,
  JUDGE_REPORT_SCHEMA,
  type JudgeFinding,
  type JudgeLocation,
  type JudgeNotAssessed,
  type JudgePass,
  type JudgeReportDisposition,
  type JudgeReportV1,
  type JudgeVerdict,
  type PageContentContractRoute,
  type StructuredContentRoute,
} from "@quantum-l9/bot-interop";
import { collectRouteText, isInsideVerbatimFactSentence } from "./claim-grounding.js";
import { DEEPSEEK_PROVIDER_POLICIES } from "./deepseek-llm.js";
import { loadDeepSeekProviderConfig } from "./deepseek-provider-config.js";
import type { JudgeEnforcement } from "./judge-enforcement.js";
import type { JudgeFindingReply, ParsedContentValidationVerdict } from "./schema-guards.js";

/** Version of the judge's rubric and prompt (content-validator.ts). */
export const SEMANTIC_JUDGE_RUBRIC_VERSION = "seo-bot.semantic-judge/2";

/** Criteria the judge is asked to name a finding by. */
export const SEMANTIC_JUDGE_CRITERIA = [
  "required_topic",
  "required_entity",
  "question_answered",
  "proof_requirement",
  "search_intent",
  "unsupported_claim",
  "forbidden_claim",
  "other",
] as const;

/** Severities that can block a route in blocking mode. */
const BLOCKING_SEVERITIES = new Set(["critical", "major"]);

/**
 * Criteria a supported finding may block on in blocking mode: the rubric's,
 * less `unsupported_claim` (claim grounding is deterministic authority) and
 * `other`. A criterion outside the rubric, including a misspelling of
 * `unsupported_claim`, is reported but never blocks.
 */
const BLOCKING_CRITERIA: ReadonlySet<string> = new Set(
  SEMANTIC_JUDGE_CRITERIA.filter(
    (criterion) => criterion !== "unsupported_claim" && criterion !== "other",
  ),
);

/** What happened when the judge was (or was not) asked about one draft. */
export type SemanticJudgeOutcome =
  | { status: "not_run"; reason: string }
  | { status: "unusable"; reason: string }
  | { status: "replied"; reply: ParsedContentValidationVerdict };

/** One judge finding after verification against the judged route. */
export interface VerifiedJudgeFinding {
  finding: JudgeFinding;
  /** Supported, severe enough, and of a criterion the judge may block on. */
  blocks_in_blocking_mode: boolean;
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function sectionText(route: StructuredContentRoute, sectionId: string): string | null {
  const section = route.sections.find((candidate) => candidate.section_id === sectionId);
  if (!section) return null;
  return collectRouteText({
    ...route,
    metadata: { ...route.metadata, title: "", description: "" },
    sections: [section],
    faqs: [],
    internal_links: [],
  });
}

function requirementSection(
  contractRoute: PageContentContractRoute,
  requirementId: string,
): string | null {
  const wanted = requirementId.trim();
  for (const section of contractRoute.sections) {
    if (section.content_requirements.requirement_ids.includes(wanted)) return section.section_id;
  }
  return null;
}

/**
 * The verified part of what the judge said about where the finding is, or null
 * when none of it checks out. `note` explains anything it asserted that did not.
 */
function verifyLocation(
  reply: JudgeFindingReply,
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
): { location: JudgeLocation | null; requirementId: string | null; notes: string[] } {
  const notes: string[] = [];
  const claimedSection = reply.section_id?.trim() || null;
  const sectionKnown =
    claimedSection !== null &&
    contractRoute.sections.some((section) => section.section_id === claimedSection);
  if (claimedSection !== null && !sectionKnown) {
    notes.push(`cited section "${claimedSection}", which the contract route does not declare`);
  }

  let span: string | null = null;
  const claimedSpan = reply.quoted_span?.trim() || null;
  if (claimedSpan !== null) {
    const haystack = sectionKnown
      ? (sectionText(route, claimedSection as string) ?? "")
      : collectRouteText(route);
    if (normalize(haystack).includes(normalize(claimedSpan))) span = claimedSpan;
    else
      notes.push(
        `quoted ${JSON.stringify(claimedSpan)}, which does not occur in the judged ${
          sectionKnown ? `section "${claimedSection}"` : "route"
        }`,
      );
  }

  let requirementId: string | null = null;
  let requirementOwner: string | null = null;
  const claimedRequirement = reply.requirement_id?.trim() || null;
  if (claimedRequirement !== null) {
    requirementOwner = requirementSection(contractRoute, claimedRequirement);
    if (requirementOwner !== null) requirementId = claimedRequirement;
    else
      notes.push(`cited requirement "${claimedRequirement}", which the contract does not declare`);
  }

  if (span === null && requirementId === null) return { location: null, requirementId, notes };
  const section = span !== null && sectionKnown ? claimedSection : requirementOwner;
  const location: JudgeLocation = {
    route: route.path,
    ...(section ? { section } : {}),
    ...(span !== null ? { quoted_span: span } : {}),
  };
  return { location, requirementId, notes };
}

/** Verify each finding of one judge reply against the route it judged. */
export function verifyJudgeFindings(
  reply: ParsedContentValidationVerdict,
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  enforcement?: JudgeEnforcement,
): VerifiedJudgeFinding[] {
  const verified: VerifiedJudgeFinding[] = [];
  const routeText = collectRouteText(route);
  reply.findings.forEach((entry, index) => {
    const { location, requirementId, notes } = verifyLocation(entry, route, contractRoute);
    // Advisory mode (D14, ADR-0019): a forbidden-claim finding against text the
    // copy gate exempts as a verified fact restated verbatim is a note, never a
    // failure, so it cannot turn the report's verdict to fail. Blocking mode is
    // unchanged: its findings keep the judge's severity.
    const exemptFact =
      enforcement === "advisory" &&
      entry.criterion === "forbidden_claim" &&
      location?.quoted_span !== undefined &&
      isInsideVerbatimFactSentence(routeText, location.quoted_span, contractRoute.business_facts);
    const observed = entry.observed.trim();
    const unsupported = location === null || observed === "";
    const criterion = requirementId ? `${entry.criterion} (${requirementId})` : entry.criterion;
    if (!(SEMANTIC_JUDGE_CRITERIA as readonly string[]).includes(entry.criterion)) {
      notes.push(`criterion "${entry.criterion}" is not in the rubric`);
    }
    const verifiedReason =
      notes.length > 0 ? `${entry.reason} [not verified: ${notes.join("; ")}]` : entry.reason;
    const reason = exemptFact
      ? `${verifiedReason} [note: the copy gate exempts this text as a verified fact restated verbatim; not a failure]`
      : verifiedReason;
    const finding: JudgeFinding = {
      finding_id: `${route.route_id}.judge.${index + 1}`,
      trial: 1,
      criterion,
      location,
      observed,
      reason,
      severity: exemptFact ? "info" : entry.severity,
      confidence: entry.confidence,
      suggested_direction: entry.suggested_direction,
      unsupported_opinion: unsupported,
    };
    verified.push({
      finding,
      blocks_in_blocking_mode:
        !exemptFact &&
        !unsupported &&
        BLOCKING_SEVERITIES.has(entry.severity) &&
        BLOCKING_CRITERIA.has(entry.criterion),
    });
  });
  // The original verdict's two string lists carry no location and no
  // severity. They are kept, as unsupported opinions, so nothing the judge
  // said is lost; they never block.
  const legacy = [
    ...reply.unsupported_claims.map((text) => ({ criterion: "unsupported_claim", text })),
    ...reply.failed_requirements.map((text) => ({ criterion: "failed_requirement", text })),
  ];
  legacy.forEach((entry, index) => {
    verified.push({
      finding: {
        finding_id: `${route.route_id}.judge.list.${index + 1}`,
        trial: 1,
        criterion: entry.criterion,
        location: null,
        observed: entry.text,
        reason:
          "listed by the judge without a location, severity or confidence (confidence recorded as 0)",
        severity: "info",
        confidence: 0,
        suggested_direction: "content",
        unsupported_opinion: true,
      },
      blocks_in_blocking_mode: false,
    });
  });
  return verified;
}

/** The repair and terminal-error text for a blocking judge finding. */
export function renderBlockingJudgeFinding(finding: JudgeFinding): string {
  const where = [
    finding.location?.section ? `section "${finding.location.section}"` : null,
    finding.location?.quoted_span ? `at ${JSON.stringify(finding.location.quoted_span)}` : null,
  ]
    .filter(Boolean)
    .join(" ");
  return `semantic judge (${finding.severity}) ${finding.criterion}${where ? ` in ${where}` : ""}: ${finding.reason} Observed: ${finding.observed}`;
}

export interface JudgeReportContext {
  build_id: string;
  route: StructuredContentRoute;
  contract_route: PageContentContractRoute;
  /** Payload digest of the PageContentContract the route was produced from. */
  contract_payload_digest: string;
  enforcement: JudgeEnforcement;
  outcome: SemanticJudgeOutcome;
  /** Findings already verified for this outcome (avoids verifying twice). */
  verified?: VerifiedJudgeFinding[];
}

/** sha256 of the judged route, as the subject's lineage. */
export function judgedRouteDigest(route: StructuredContentRoute): string {
  return createHash("sha256").update(canonicalJson(route)).digest("hex");
}

function digestOnly(value: string): string {
  const hex = value.startsWith("sha256:") ? value.slice("sha256:".length) : value;
  return /^[0-9a-f]{64}$/.test(hex) ? hex : createHash("sha256").update(value).digest("hex");
}

/** The configured judge model and the settings every judge request is sent with. */
function producer(): JudgeReportV1["producer"] {
  const policy = DEEPSEEK_PROVIDER_POLICIES.CONTENT_VALIDATION;
  let model = process.env.DEEPSEEK_MODEL?.trim() || "";
  if (!model) {
    try {
      model = loadDeepSeekProviderConfig().default_model;
    } catch {
      model = "unknown";
    }
  }
  return {
    judge_id: "seo-bot.semantic-judge",
    model: {
      provider: "deepseek",
      model,
      settings: {
        operation: "CONTENT_VALIDATION",
        policy: policy.name,
        thinking: policy.thinking,
        response_format: policy.responseFormat,
        temperature: policy.temperature,
        model_source: "configuration",
      },
    },
    rubric_version: SEMANTIC_JUDGE_RUBRIC_VERSION,
  };
}

function overallFor(
  outcome: SemanticJudgeOutcome,
  verified: readonly VerifiedJudgeFinding[],
): JudgeVerdict {
  if (outcome.status === "not_run") return "not_run";
  if (outcome.status === "unusable") return "inconclusive";
  const supportedSevere = verified.some(
    (entry) =>
      !entry.finding.unsupported_opinion && BLOCKING_SEVERITIES.has(entry.finding.severity),
  );
  if (supportedSevere) return "fail";
  const { reply } = outcome;
  return reply.contract_passed && reply.seo_blueprint_passed ? "pass" : "inconclusive";
}

function aggregationDescription(overall: JudgeVerdict, enforcement: JudgeEnforcement): string {
  const base =
    "One trial per judged draft. fail when the judge gave at least one located, evidenced " +
    "finding of severity critical or major; pass when it returned both booleans true and no " +
    "such finding; inconclusive otherwise, including a false verdict with no supported finding " +
    "and a reply that could not be used.";
  const effect =
    enforcement === "advisory"
      ? " Enforcement advisory: the verdict fails no route."
      : " Enforcement blocking: supported critical or major findings, other than unsupported_claim, fail the route.";
  return overall === "not_run"
    ? "The judge was not asked about this draft; no trial ran."
    : base + effect;
}

function passesFor(
  outcome: SemanticJudgeOutcome,
  overall: JudgeVerdict,
  route: StructuredContentRoute,
): JudgePass[] {
  if (outcome.status !== "replied") return [];
  const passes: JudgePass[] = outcome.reply.passes.map((entry) => {
    const section = entry.section_id?.trim();
    const known = section && route.sections.some((s) => s.section_id === section);
    return {
      criterion: entry.criterion,
      detail: entry.detail,
      ...(known ? { location: { route: route.path, section } } : {}),
    };
  });
  if (overall === "pass" && passes.length === 0) {
    passes.push({
      criterion: "semantic contract review",
      detail:
        "The judge returned contract_passed and seo_blueprint_passed true and named nothing " +
        `that failed; it listed no individual passes. Sections judged: ${route.sections
          .map((section) => section.section_id)
          .join(", ")}.`,
      location: { route: route.path },
    });
  }
  return passes;
}

function notAssessedFor(
  outcome: SemanticJudgeOutcome,
  overall: JudgeVerdict,
  verified: readonly VerifiedJudgeFinding[],
): JudgeNotAssessed[] {
  if (outcome.status === "not_run") return [{ what: "semantic review", reason: outcome.reason }];
  if (outcome.status === "unusable") {
    return [
      {
        what: "semantic review",
        reason: `the judge reply could not be used: ${outcome.reason}`,
      },
    ];
  }
  const items: JudgeNotAssessed[] = outcome.reply.not_assessed.map((entry) => ({ ...entry }));
  if (overall === "inconclusive") {
    const unsupported = verified.filter((entry) => entry.finding.unsupported_opinion).length;
    items.push({
      what: "semantic verdict",
      reason:
        `the judge returned contract_passed=${outcome.reply.contract_passed} and ` +
        `seo_blueprint_passed=${outcome.reply.seo_blueprint_passed} without a located, evidenced ` +
        `finding of severity critical or major (${unsupported} unsupported opinion(s) recorded)`,
    });
  }
  return items;
}

/** A disposition before anything was done with the report. */
export function initialDisposition(): JudgeReportDisposition {
  return {
    written_to_evidence: false,
    returned_to_caller: false,
    shown_to_operator: false,
    fed_to_repair: false,
    changed_anything: false,
  };
}

/** Build and validate one judge report for one judged (or not judged) draft. */
export function buildSemanticJudgeReport(
  context: JudgeReportContext,
  disposition: JudgeReportDisposition = initialDisposition(),
): JudgeReportV1 {
  const { outcome, route, contract_route: contractRoute } = context;
  const verified =
    context.verified ??
    (outcome.status === "replied"
      ? verifyJudgeFindings(outcome.reply, route, contractRoute, context.enforcement)
      : []);
  const overall = overallFor(outcome, verified);
  const report: JudgeReportV1 = {
    schema: JUDGE_REPORT_SCHEMA,
    producer: producer(),
    subject: {
      build_id: context.build_id,
      route: route.path,
      viewport: null,
      section: null,
      artifacts: [
        {
          artifact: `structured_content_route:${route.route_id}`,
          digest: judgedRouteDigest(route),
        },
        {
          artifact: "page_content_contract",
          digest: digestOnly(context.contract_payload_digest),
        },
      ],
    },
    verdict: {
      overall,
      per_trial: overall === "not_run" ? [] : [{ trial: 1, verdict: overall }],
      aggregation: {
        rule: "single_trial",
        description: aggregationDescription(overall, context.enforcement),
      },
      trial_disagreement: false,
    },
    findings: verified.map((entry) => entry.finding),
    not_assessed: notAssessedFor(outcome, overall, verified),
    passes: passesFor(outcome, overall, route),
    disposition: { ...disposition },
  };
  assertJudgeReport(report);
  return report;
}
