/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * AEO/GEO FAQ optimization on the route-owned content authority (campaign 10).
 *
 * The monthly FAQ optimization used to write one generic FAQ page at a
 * hardcoded `/faq` URL, under a prompt that demanded statistics and "19+ data
 * points". It now uses the same authority the build uses:
 *
 *   - the content plan is the client's latest sealed PageContentContract; each
 *     un-cited query goes to the route that owns that information need (an FAQ
 *     section and the best match with the route's queries, topics and FAQ
 *     questions), and its FAQ destination is that route's path. No route owns
 *     it → it is reported unowned, never sent to an invented page;
 *   - answers are written from that route's verified facts only. Nothing asks
 *     for numbers, and an answer with a number no verified fact carries is
 *     dropped, as is a token answer (the build's FAQ coverage floor);
 *   - a citation check that could not observe the answer engine is
 *     `unobserved`, never a negative "not cited" result.
 *
 * Everything here is deterministic and pure; index.ts does the I/O.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type {
  PageContentContractRoute,
  PageContentContractV1,
  VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";
import { factNumbers, isFaqContractSection } from "../../build-intelligence/claim-grounding.js";
import { informationCoverage, queryTerms } from "../../build-intelligence/content-duplication.js";
import { FAQ_ANSWER_MIN_WORDS } from "../../build-intelligence/structured-content-faq.js";

/* ── Citation observations ──────────────────────────────────────────────────── */

/**
 * One citation check. `unobserved` means the engine was not observed (error,
 * no API for the platform): it says nothing about whether the client is cited,
 * so it is never stored or counted as a negative result.
 */
export type CitationObservation =
  | {
      status: "observed";
      platform: string;
      query: string;
      cited: boolean;
      citedUrl: string | null;
      competitorCited: string | null;
      response: string;
    }
  | { status: "unobserved"; platform: string; query: string; reason: string };

/** Classify an answer engine's citations for one client domain. */
export function classifyCitations(
  platform: string,
  query: string,
  clientDomain: string,
  observation: { content: string; citations: string[] },
): CitationObservation {
  const domain = clientDomain.replace("www.", "");
  const citedUrl = observation.citations.find((c) => c.includes(domain)) ?? null;
  return {
    status: "observed",
    platform,
    query,
    cited: citedUrl !== null,
    citedUrl,
    competitorCited: observation.citations.find((c) => !c.includes(domain)) ?? null,
    response: observation.content.slice(0, 500),
  };
}

/** Totals of a citation run: unobserved checks are neither cited nor un-cited. */
export function citationTotals(observations: readonly CitationObservation[]): {
  observedCount: number;
  citedCount: number;
  unobservedCount: number;
} {
  const observed = observations.filter((o) => o.status === "observed");
  return {
    observedCount: observed.length,
    citedCount: observed.filter((o) => o.status === "observed" && o.cited).length,
    unobservedCount: observations.length - observed.length,
  };
}

/** Fewest observed checks before an all-negative run raises a zero-citation alert. */
export const ZERO_CITATION_ALERT_MIN_OBSERVED = 3;

/** Whether a run is evidence that no checked query cites the client. */
export function isZeroCitationResult(totals: ReturnType<typeof citationTotals>): boolean {
  return totals.observedCount >= ZERO_CITATION_ALERT_MIN_OBSERVED && totals.citedCount === 0;
}

/* ── Route ownership ────────────────────────────────────────────────────────── */

/** Share of a query's subject terms a route must carry to own it. */
export const FAQ_OWNERSHIP_MIN_COVERAGE = 0.5;

function routeNeedTerms(route: PageContentContractRoute): Set<string> {
  const texts = [
    route.search_context.primary_query,
    ...route.search_context.supporting_queries,
    ...route.search_context.topics,
    ...route.sections.flatMap((section) => section.content_requirements.questions),
  ];
  const terms = new Set<string>();
  for (const text of texts) for (const term of queryTerms(text)) terms.add(term);
  return terms;
}

/**
 * The route that owns a query's information need: among routes with an FAQ
 * section, the one whose queries, topics and FAQ questions cover the most of
 * the query's subject terms, at least FAQ_OWNERSHIP_MIN_COVERAGE; the earlier
 * route wins a tie. Undefined when no route owns it.
 */
export function faqOwnerRoute(
  contract: PageContentContractV1,
  query: string,
): PageContentContractRoute | undefined {
  const terms = queryTerms(query);
  let best: { route: PageContentContractRoute; coverage: number } | undefined;
  for (const route of contract.routes) {
    if (!route.sections.some(isFaqContractSection)) continue;
    const coverage = informationCoverage(terms, routeNeedTerms(route));
    if (coverage < FAQ_OWNERSHIP_MIN_COVERAGE) continue;
    if (!best || coverage > best.coverage) best = { route, coverage };
  }
  return best?.route;
}

export interface FaqAssignment {
  route: PageContentContractRoute;
  queries: string[];
}

/** Group queries by their owning route, in contract order; report the unowned. */
export function assignQueriesToRoutes(
  contract: PageContentContractV1,
  queries: readonly string[],
): { assignments: FaqAssignment[]; unowned: string[] } {
  const byRoute = new Map<string, string[]>();
  const unowned: string[] = [];
  for (const query of queries) {
    const owner = faqOwnerRoute(contract, query);
    if (!owner) {
      unowned.push(query);
      continue;
    }
    byRoute.set(owner.route_id, [...(byRoute.get(owner.route_id) ?? []), query]);
  }
  return {
    assignments: contract.routes
      .filter((route) => byRoute.has(route.route_id))
      .map((route) => ({ route, queries: byRoute.get(route.route_id) ?? [] })),
    unowned,
  };
}

/** The FAQ destination of a route on the client's domain: the route's own path. */
export function faqDestination(clientDomain: string, route: PageContentContractRoute): string {
  const host = clientDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `https://${host}${route.path.startsWith("/") ? route.path : `/${route.path}`}`;
}

/* ── Prompt and acceptance ──────────────────────────────────────────────────── */

/** The system prompt: answer from verified facts only; never invent data. */
export const FAQ_OPTIMIZATION_SYSTEM_PROMPT =
  "You write FAQ entries for one page of a business website so answer engines can cite them. " +
  "RULES: 1. Answer each question directly in the first sentence, in 40 to 80 words. " +
  "2. Use ONLY the verified facts supplied. Never invent statistics, numbers, prices, " +
  "percentages, timeframes, client counts, ratings or any other data; a number may appear only " +
  "when a verified fact states it. 3. When the facts cannot answer a question, leave that " +
  "question out rather than guess. 4. Stay on this page's subject; do not repeat what other " +
  "pages cover. 5. Each question ends with a question mark. " +
  'FORMAT: Return a JSON array of objects: [{ "question": "...", "answer": "..." }]';

/** The user prompt for one owning route. */
export function faqOptimizationUserPrompt(args: {
  clientDomain: string;
  route: PageContentContractRoute;
  uncitedQueries: readonly string[];
  citedQueries: readonly string[];
}): string {
  const { route } = args;
  return JSON.stringify(
    {
      domain: args.clientDomain,
      page: { path: route.path, purpose: route.purpose, search_context: route.search_context },
      verified_facts: route.business_facts.map((fact) => ({ key: fact.key, value: fact.value })),
      forbidden_claims: route.forbidden_claims,
      queries_not_yet_cited: args.uncitedQueries,
      queries_already_cited: args.citedQueries,
      task: "Write 3 to 6 FAQ entries for this page that answer the queries not yet cited.",
    },
    null,
    2,
  );
}

export interface FaqDraft {
  question: string;
  answer: string;
}

/** Numbers a text states, normalized as the build's grounding normalizes them. */
function textNumbers(text: string): string[] {
  return [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((match) => match[0].replaceAll(",", ""));
}

/**
 * Keep the drafts that a build would accept: a real question, an answer of at
 * least FAQ_ANSWER_MIN_WORDS words, and no number a verified fact does not
 * state. Each dropped draft is reported with its reason; nothing is rewritten.
 */
export function acceptFaqDrafts(
  drafts: unknown,
  facts: readonly VerifiedBusinessFact[],
): { accepted: FaqDraft[]; rejected: Array<{ question: string; reason: string }> } {
  const accepted: FaqDraft[] = [];
  const rejected: Array<{ question: string; reason: string }> = [];
  if (!Array.isArray(drafts)) return { accepted, rejected };
  const grounded = factNumbers([...facts]);
  for (const raw of drafts) {
    const item = raw as { question?: unknown; answer?: unknown };
    const question = typeof item?.question === "string" ? item.question.trim() : "";
    const answer = typeof item?.answer === "string" ? item.answer.trim() : "";
    if (!question.endsWith("?")) {
      rejected.push({ question, reason: "not a question" });
      continue;
    }
    if (answer.split(/\s+/).filter(Boolean).length < FAQ_ANSWER_MIN_WORDS) {
      rejected.push({ question, reason: `answer under ${FAQ_ANSWER_MIN_WORDS} words` });
      continue;
    }
    const invented = textNumbers(`${question} ${answer}`).filter((n) => !grounded.has(n));
    if (invented.length > 0) {
      rejected.push({
        question,
        reason: `states ${invented.join(", ")}, which no verified fact states`,
      });
      continue;
    }
    accepted.push({ question, answer });
  }
  return { accepted, rejected };
}

/** Parse the model's reply: a JSON array, possibly fenced. Anything else is no drafts. */
export function parseFaqReply(reply: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(reply)?.[1];
  try {
    return JSON.parse((fenced ?? reply).trim()) as unknown;
  } catch {
    return [];
  }
}
