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
 *      silent empty section. What an answer may claim is
 *      judged by the existing claim grounding, which already reads every FAQ
 *      question and answer (claim-grounding.ts collectRouteText).
 *
 *   2. Provenance. Every accepted FAQ item is labelled either an observed buyer
 *      question (the research lane saw it asked: query, source, capture time)
 *      or an inferred opportunity (the writer chose it from the contract). The
 *      label is evidence beside the sealed package, never inside it: the shared
 *      StructuredContentRoute FAQ shape is a bot-interop contract.
 *
 * Observed-question evidence comes from the research lane (F-005) in the shape
 * BuyerQuestionResearch below. "Provider unavailable" is its own status and
 * carries no questions by construction, so it can never be read as observed
 * questions; an observed result with no questions, or an item without its
 * query, source or capture time, is rejected rather than downgraded.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { PageContentContractRoute, StructuredContentRoute } from "@quantum-l9/bot-interop";
import { isFaqContractSection } from "./claim-grounding.js";

/* ── F-005 interface (research lane → content intelligence) ─────────────────── */

/** One buyer question the research lane observed being asked. */
export interface ObservedBuyerQuestion {
  /** The question as observed. */
  question: string;
  /** The search query whose results surfaced it. */
  query: string;
  /** Where it was observed (e.g. a SERP feature name); never a model's guess. */
  source: string;
  /** ISO-8601 capture time of the observation. */
  captured_at: string;
  /** The route the research lane assigned it to; absent means any route. */
  route_id?: string;
}

/**
 * The research lane's answer to "what do buyers ask?". `unavailable` means no
 * observation was made (provider down, unconfigured, held); it carries no
 * questions, so nothing downstream can mistake it for an observation.
 */
export type BuyerQuestionResearch =
  | { status: "observed"; questions: ObservedBuyerQuestion[] }
  | { status: "unavailable"; provider: string; reason: string; checked_at: string };

/** The research evidence is malformed; it is refused, never coerced. */
export class BuyerQuestionResearchInvalidError extends Error {
  readonly code = "BUYER_QUESTION_RESEARCH_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "BuyerQuestionResearchInvalidError";
  }
}

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isIsoTime = (value: unknown): value is string =>
  nonEmpty(value) && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));

/**
 * Validate research evidence at the boundary. Throws on anything that would
 * let an unobserved question pass as observed.
 */
export function parseBuyerQuestionResearch(value: unknown): BuyerQuestionResearch {
  const input = value as Record<string, unknown> | null;
  if (!input || typeof input !== "object") {
    throw new BuyerQuestionResearchInvalidError("buyer question research is not an object");
  }
  if (input.status === "unavailable") {
    if ("questions" in input) {
      throw new BuyerQuestionResearchInvalidError(
        "an unavailable research result must not carry questions",
      );
    }
    if (!nonEmpty(input.provider) || !nonEmpty(input.reason) || !isIsoTime(input.checked_at)) {
      throw new BuyerQuestionResearchInvalidError(
        "an unavailable research result needs provider, reason and an ISO-8601 checked_at",
      );
    }
    return {
      status: "unavailable",
      provider: input.provider,
      reason: input.reason,
      checked_at: input.checked_at,
    };
  }
  if (input.status !== "observed") {
    throw new BuyerQuestionResearchInvalidError(
      `unknown buyer question research status: ${JSON.stringify(input.status)}`,
    );
  }
  if (!Array.isArray(input.questions) || input.questions.length === 0) {
    throw new BuyerQuestionResearchInvalidError(
      "an observed research result must carry at least one question; report no observation as unavailable",
    );
  }
  const questions = input.questions.map((raw, index): ObservedBuyerQuestion => {
    const item = raw as Record<string, unknown>;
    if (!nonEmpty(item?.question) || !nonEmpty(item.query) || !nonEmpty(item.source)) {
      throw new BuyerQuestionResearchInvalidError(
        `observed question ${index} needs question, query and source`,
      );
    }
    if (!isIsoTime(item.captured_at)) {
      throw new BuyerQuestionResearchInvalidError(
        `observed question ${index} needs an ISO-8601 captured_at`,
      );
    }
    return {
      question: item.question,
      query: item.query,
      source: item.source,
      captured_at: item.captured_at,
      ...(nonEmpty(item.route_id) ? { route_id: item.route_id } : {}),
    };
  });
  return { status: "observed", questions };
}

/** The observed questions that belong to a route (assigned to it, or to none). */
export function observedQuestionsForRoute(
  research: BuyerQuestionResearch | undefined,
  routeId: string,
): ObservedBuyerQuestion[] {
  if (research?.status !== "observed") return [];
  return research.questions.filter(
    (question) => question.route_id === undefined || question.route_id === routeId,
  );
}

/* ── Provenance ─────────────────────────────────────────────────────────────── */

export type FaqItemProvenance =
  | {
      kind: "observed_buyer_question";
      query: string;
      source: string;
      captured_at: string;
    }
  | {
      kind: "inferred_opportunity";
      /** Why it is inferred: the research status the route was written under. */
      basis: "no_matching_observation" | "research_unavailable" | "research_not_supplied";
    };

export interface FaqItemRecord {
  index: number;
  question: string;
  provenance: FaqItemProvenance;
}

export interface RouteFaqProvenance {
  route_id: string;
  items: FaqItemRecord[];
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
 * Whether an FAQ question asks the observed question: the same subject words,
 * allowing reordering and a changed question word. Both term sets must hold at
 * least two words, and each must contain at least 80% of the other.
 */
export function asksObservedQuestion(faqQuestion: string, observed: string): boolean {
  const a = questionTerms(faqQuestion);
  const b = questionTerms(observed);
  if (a.size < 2 || b.size < 2) return false;
  let shared = 0;
  for (const term of a) if (b.has(term)) shared += 1;
  return shared / a.size >= 0.8 && shared / b.size >= 0.8;
}

/** Label each FAQ item of an accepted route with its provenance. */
export function faqProvenance(
  route: StructuredContentRoute,
  research: BuyerQuestionResearch | undefined,
): RouteFaqProvenance {
  const observed = observedQuestionsForRoute(research, route.route_id);
  const basis: Extract<FaqItemProvenance, { kind: "inferred_opportunity" }>["basis"] =
    research === undefined
      ? "research_not_supplied"
      : research.status === "unavailable"
        ? "research_unavailable"
        : "no_matching_observation";
  return {
    route_id: route.route_id,
    items: route.faqs.map((faq, index) => {
      const match = observed.find((candidate) =>
        asksObservedQuestion(faq.question, candidate.question),
      );
      return {
        index,
        question: faq.question,
        provenance: match
          ? {
              kind: "observed_buyer_question",
              query: match.query,
              source: match.source,
              captured_at: match.captured_at,
            }
          : { kind: "inferred_opportunity", basis },
      };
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
 * Prompt block naming the observed buyer questions for a route, when any. The
 * writer answers them only from the verified facts.
 */
export function observedQuestionsPromptBlock(
  research: BuyerQuestionResearch | undefined,
  routeId: string,
): Record<string, unknown> {
  const observed = observedQuestionsForRoute(research, routeId);
  if (observed.length === 0) return {};
  return {
    observed_buyer_questions: {
      note:
        "Buyers were observed asking these questions. Prefer them for this route's faqs, " +
        "phrased as observed, and answer each only from the verified facts; when the facts " +
        "cannot answer one, leave it out rather than invent an answer.",
      questions: observed.map((question) => question.question),
    },
  };
}
