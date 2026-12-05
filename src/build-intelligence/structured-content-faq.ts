/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Structured-content FAQ coverage and provenance (campaign 10, F-008).
 *
 * Two jobs, both deterministic:
 *
 *   1. Coverage. A route whose contract has an FAQ section requires real
 *      question-and-answer pairs. A missing, empty or token FAQ is a finding of
 *      the existing duplication/copy-hygiene gate (content-duplication.ts),
 *      reported as that FAQ section having no substance, so it is repaired once
 *      and otherwise fails the route before the package is sealed — never a
 *      silent empty section. What an answer may claim is judged by the existing
 *      claim grounding, which already reads every FAQ question and answer
 *      (claim-grounding.ts collectRouteText).
 *
 *   2. Provenance. Every accepted FAQ item is labelled `observed` (built from a
 *      question the research lane observed: query, source, capture time) or
 *      `inferred` (from the blueprint's LLM `questions`, or the writer's own
 *      choice). The label is evidence beside the sealed package, never inside
 *      it: the shared StructuredContentRoute FAQ shape is a bot-interop contract.
 *
 * Observed-question evidence is the research lane's (F-005), carried on the
 * SEOContentBlueprint the request already supplies, in the @quantum-l9/bot-interop
 * 1.8.0 fields: `observed_questions` on each route requirement (kept apart from
 * the inferred `questions`) and `question_evidence_status` on the blueprint.
 * `none_observed` never yields an `observed` item. Under `provider_unavailable`
 * the questions the succeeding queries returned are genuine observations and
 * keep their provenance, the evidence is marked partial, and nothing is
 * synthesized for the failed queries. Evidence that contradicts its status is
 * refused.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type {
  ObservedQuestion,
  PageContentContractRoute,
  QuestionEvidenceStatus,
  SEOContentBlueprintV1,
  StructuredContentRoute,
} from "@quantum-l9/bot-interop";
import { isFaqContractSection } from "./claim-grounding.js";

/* ── F-005 interface (research lane → content intelligence) ─────────────────── */

/**
 * The question evidence a run is written under. `not_supplied` means the request
 * carried no blueprint, or one from before bot-interop 1.8.0 (no status).
 */
export interface QuestionEvidence {
  status: QuestionEvidenceStatus | "not_supplied";
  /** Observed questions per route id; empty unless status is `observed`. */
  observed: Map<string, ObservedQuestion[]>;
  /** The blueprint's inferred (LLM) questions per route id. */
  inferred: Map<string, string[]>;
}

/** The question evidence is malformed or contradicts its status; it is refused. */
export class QuestionEvidenceInvalidError extends Error {
  readonly code = "QUESTION_EVIDENCE_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "QuestionEvidenceInvalidError";
  }
}

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isIsoTime = (value: unknown): value is string =>
  nonEmpty(value) && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));

const OBSERVED_KINDS: ReadonlySet<string> = new Set([
  "people_also_ask",
  "related_question",
  "related_search",
]);
const STATUSES: ReadonlySet<string> = new Set([
  "observed",
  "none_observed",
  "provider_unavailable",
]);

function validObservedQuestion(value: unknown, where: string): ObservedQuestion {
  const item = value as Record<string, unknown> | null;
  if (
    !item ||
    !nonEmpty(item.question_id) ||
    !nonEmpty(item.text) ||
    !nonEmpty(item.query) ||
    typeof item.kind !== "string" ||
    !OBSERVED_KINDS.has(item.kind) ||
    item.source !== "dataforseo" ||
    !isIsoTime(item.captured_at)
  ) {
    throw new QuestionEvidenceInvalidError(
      `${where} needs question_id, text, a known kind, query, source "dataforseo" and an ISO-8601 captured_at`,
    );
  }
  return item as unknown as ObservedQuestion;
}

/**
 * Read the question evidence off the request's blueprint, before any spend.
 * Under `provider_unavailable`, the questions the succeeding queries returned
 * are kept as observations and the evidence stays partial; generation goes on.
 * Throws when observed questions appear
 * under `none_observed` or under no status, when `observed` carries none, or
 * when any item is malformed: an unobserved question never passes as observed.
 */
export function questionEvidenceFromBlueprint(
  blueprint: SEOContentBlueprintV1 | undefined,
): QuestionEvidence {
  const evidence: QuestionEvidence = {
    status: "not_supplied",
    observed: new Map(),
    inferred: new Map(),
  };
  if (!blueprint) return evidence;
  const status = blueprint.question_evidence_status;
  if (status !== undefined && !STATUSES.has(status)) {
    throw new QuestionEvidenceInvalidError(
      `unknown question_evidence_status: ${JSON.stringify(status)}`,
    );
  }
  evidence.status = status ?? "not_supplied";
  let observedCount = 0;
  for (const route of blueprint.routes) {
    const observed: ObservedQuestion[] = [];
    const inferred: string[] = [];
    route.requirements.forEach((requirement, index) => {
      inferred.push(...requirement.questions);
      const items = requirement.observed_questions ?? [];
      // provider_unavailable may carry the questions read from the queries that
      // succeeded (bot-interop 1.8.0, AUDIT-211-1). They are genuine
      // observations and keep their provenance; the evidence stays partial (its
      // status is carried through, never upgraded), and nothing is synthesized
      // for the queries that failed (CTO ruling 2026-12-04). Items under
      // none_observed, or under no status, contradict it and are refused.
      if (items.length > 0 && status !== "observed" && status !== "provider_unavailable") {
        throw new QuestionEvidenceInvalidError(
          `route "${route.route_id}" requirement ${index} carries observed_questions under question_evidence_status ${JSON.stringify(status ?? null)}`,
        );
      }
      items.forEach((item, at) => {
        const valid = validObservedQuestion(
          item,
          `route "${route.route_id}" observed question ${at}`,
        );
        observed.push(valid);
      });
    });
    observedCount += observed.length;
    evidence.observed.set(route.route_id, observed);
    evidence.inferred.set(route.route_id, inferred);
  }
  if (status === "observed" && observedCount === 0) {
    throw new QuestionEvidenceInvalidError(
      'question_evidence_status "observed" with no observed_questions; report it as none_observed',
    );
  }
  return evidence;
}

/* ── Provenance ─────────────────────────────────────────────────────────────── */

export type FaqItemProvenance =
  | {
      kind: "observed";
      question_id: string;
      observation_kind: ObservedQuestion["kind"];
      query: string;
      source: ObservedQuestion["source"];
      captured_at: string;
    }
  | {
      kind: "inferred";
      /** Where the question came from: the blueprint's LLM questions, or the writer. */
      basis: "blueprint_question" | "writer_opportunity";
      /** The research status the route was written under. */
      evidence_status: QuestionEvidence["status"];
    };

export interface FaqItemRecord {
  index: number;
  question: string;
  provenance: FaqItemProvenance;
}

export interface RouteFaqProvenance {
  route_id: string;
  /**
   * Whether the question evidence behind these items is partial: the research
   * provider failed for some queries (`provider_unavailable`), so observed items
   * cover only the queries that succeeded and are never complete coverage.
   */
  evidence_partial: boolean;
  items: FaqItemRecord[];
}

/** Statuses under which a blueprint's observed questions are genuine observations. */
function carriesObservations(status: QuestionEvidence["status"]): boolean {
  return status === "observed" || status === "provider_unavailable";
}

/** Question words a match ignores: phrasing, not subject. */
const QUESTION_GLUE = new Set(
  (
    "a an the and or of to in on for with is are was were be do does did can could should " +
    "would will i we you my our your it its this that what how why when where which who whom " +
    "much many there their they them me us"
  ).split(" "),
);

function questionTerms(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .split(" ")
      .filter((word) => word.length > 0 && !QUESTION_GLUE.has(word)),
  );
}

/**
 * Whether an FAQ question asks the given question: the same subject words,
 * allowing reordering and a changed question word. Both term sets must hold at
 * least two words, and each must contain at least 80% of the other.
 */
export function asksSameQuestion(faqQuestion: string, other: string): boolean {
  const a = questionTerms(faqQuestion);
  const b = questionTerms(other);
  if (a.size < 2 || b.size < 2) return false;
  let shared = 0;
  for (const term of a) if (b.has(term)) shared += 1;
  return shared / a.size >= 0.8 && shared / b.size >= 0.8;
}

/**
 * Label each FAQ item of an accepted route. An item that asks an observed
 * question is `observed`, with that observation's provenance; any other is
 * `inferred`, from a blueprint question or the writer's own choice, and is
 * never relabelled. Under `provider_unavailable` the observed questions are
 * those the succeeding queries returned, and the route is marked
 * `evidence_partial`.
 */
export function faqProvenance(
  route: StructuredContentRoute,
  evidence: QuestionEvidence,
  contractRoute?: PageContentContractRoute,
): RouteFaqProvenance {
  const observed = carriesObservations(evidence.status)
    ? (evidence.observed.get(route.route_id) ?? [])
    : [];
  const inferred = [
    ...(evidence.inferred.get(route.route_id) ?? []),
    ...(contractRoute?.sections.flatMap((section) => section.content_requirements.questions) ?? []),
  ];
  return {
    route_id: route.route_id,
    evidence_partial: evidence.status === "provider_unavailable",
    items: route.faqs.map((faq, index) => {
      const match = observed.find((candidate) => asksSameQuestion(faq.question, candidate.text));
      const provenance: FaqItemProvenance = match
        ? {
            kind: "observed",
            question_id: match.question_id,
            observation_kind: match.kind,
            query: match.query,
            source: match.source,
            captured_at: match.captured_at,
          }
        : {
            kind: "inferred",
            basis: inferred.some((question) => asksSameQuestion(faq.question, question))
              ? "blueprint_question"
              : "writer_opportunity",
            evidence_status: evidence.status,
          };
      return { index, question: faq.question, provenance };
    }),
  };
}

/* ── Coverage ───────────────────────────────────────────────────────────────── */

/** Fewest question-and-answer pairs a route with an FAQ section carries. */
export const FAQ_MIN_ITEMS = 2;
/** Fewest words a substantive FAQ answer carries. */
export const FAQ_ANSWER_MIN_WORDS = 12;

const words = (text: string): string[] => text.trim().split(/\s+/).filter(Boolean);

/** Whether the route's contract requires FAQs: it has an FAQ section. */
export function routeRequiresFaq(contractRoute: PageContentContractRoute): boolean {
  return contractRoute.sections.some(isFaqContractSection);
}

/**
 * What is wrong with a route's FAQ coverage, in words a reader can act on. A
 * route with an FAQ section needs at least FAQ_MIN_ITEMS pairs, each a real
 * question (ending with "?") and an answer of at least FAQ_ANSWER_MIN_WORDS
 * words. An empty answer is the rendered EMPTY_FAQ_ANSWER rule's
 * (rendered-content-findings.ts), so it is not reported twice here.
 */
export function faqCoverageProblems(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
): string[] {
  if (!routeRequiresFaq(contractRoute)) return [];
  const problems: string[] = [];
  const faqs = route.faqs ?? [];
  if (faqs.length < FAQ_MIN_ITEMS) {
    problems.push(`faqs[] holds ${faqs.length} item(s); at least ${FAQ_MIN_ITEMS} are required`);
  }
  faqs.forEach((faq, index) => {
    const question = (faq.question ?? "").trim();
    const answer = (faq.answer ?? "").trim();
    if (!question.endsWith("?")) problems.push(`faqs[${index}].question is not a question`);
    const count = words(answer).length;
    if (count > 0 && count < FAQ_ANSWER_MIN_WORDS) {
      problems.push(`faqs[${index}].answer has ${count} words, under ${FAQ_ANSWER_MIN_WORDS}`);
    }
  });
  return problems;
}

/**
 * FAQ coverage findings for one route, as the existing gate reports a section
 * without substance: one per FAQ section, when the route's FAQ coverage has
 * any problem (faqCoverageProblems). The message is the thin-section message
 * the requirement checklist and repair evidence already classify; for an FAQ
 * section that evidence asks for real faqs.
 */
export function faqCoverageFindings(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
): string[] {
  if (faqCoverageProblems(route, contractRoute).length === 0) return [];
  return contractRoute.sections
    .filter(isFaqContractSection)
    .map(
      (section) => `${route.route_id}: section "${section.section_id}" has no substantive content`,
    );
}

/**
 * Prompt block naming the observed questions for a route, when the research
 * lane observed any. The writer answers them only from the verified facts.
 */
export function observedQuestionsPromptBlock(
  evidence: QuestionEvidence,
  routeId: string,
): Record<string, unknown> {
  if (!carriesObservations(evidence.status)) return {};
  const observed = evidence.observed.get(routeId) ?? [];
  if (observed.length === 0) return {};
  return {
    observed_buyer_questions: {
      note:
        "Buyers were observed asking these questions in search results. Prefer them for this " +
        "route's faqs, phrased as observed, and answer each only from the verified facts; when " +
        "the facts cannot answer one, leave it out rather than invent an answer.",
      questions: observed.map((question) => question.text),
    },
  };
}
