/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Deterministic query portfolio + bounded expansion (ZERO LLM).
 *
 * The initial portfolio is a pure function of the request: normalize, dedupe,
 * assign stable `query_id`s and deterministic weights. When the seed portfolio
 * cannot yield the required qualified donor cohort, the portfolio is EXPANDED —
 * deterministically, from the supplied seeds and market context only, in bounded
 * rounds, with the origin rule recorded for every added query.
 *
 * No LLM invents queries here. Identical requests always produce an identical
 * portfolio (and an identical expansion sequence), so the sealed
 * CompetitiveLandscape digest stays reproducible.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  type CompetitiveLandscapeResearchContext,
  type CompetitiveLandscapeV1,
  type ServiceAreaModel,
  searchPlaceName,
} from "@quantum-l9/bot-interop";
import { byCodeUnit } from "./ordering.js";

export type QueryIntent = CompetitiveLandscapeV1["query_portfolio"][number]["intent"];
export type PortfolioQuery = CompetitiveLandscapeV1["query_portfolio"][number];

export interface SeedQueryInput {
  query: string;
  intent: QueryIntent;
  weight?: number;
}

export interface MarketContext {
  niche: string;
  country: string;
  language: string;
  location_name?: string;
}

/** Where a portfolio query came from — the reproducibility ledger. */
export interface QueryProvenance {
  query_id: string;
  query: string;
  origin: "seed" | "expansion";
  /** 0 for seeds; 1..MAX_EXPANSION_ROUNDS for expansion queries. */
  expansion_round: number;
  /** Deterministic rule that produced the query ("seed" for seeds). */
  rule: string;
  /** Normalized parent query text for expansion queries. */
  derived_from?: string;
  /**
   * Research-context seeds only: the routes whose declared purpose covers the
   * offer the seed came from (empty when no route purpose names it).
   */
  related_route_ids?: string[];
  /**
   * Expansion queries under a research context only: the service-area model
   * that gated the expansion (`unknown` when the context did not declare one).
   */
  service_area_model?: ServiceAreaModel | "unknown";
}

/** A seed the research context refused to search, and why. */
export interface DroppedSeedRecord {
  query: string;
  reason: "navigation_label";
  route_id: string;
}

/**
 * Which expansion rules may run. `legacy` is a request without a research
 * context: every rule runs, exactly as before. Otherwise market-intent rules
 * (contractor, location, near-me) run only for a declared local or regional
 * service area. A `state_based` client is searched for by place, but is not
 * assumed to be a contractor or someone people look for "near me". `unknown`,
 * `national` and `remote_first` keep only the intent-neutral rules. The model is declared by the caller, never inferred
 * from the niche string.
 */
export type ExpansionPolicy =
  | { mode: "legacy" }
  | { mode: "research_context"; service_area_model: ServiceAreaModel | "unknown" };

export const LEGACY_EXPANSION_POLICY: ExpansionPolicy = { mode: "legacy" };

export function expansionPolicyFor(
  context: CompetitiveLandscapeResearchContext | undefined,
): ExpansionPolicy {
  if (!context) return LEGACY_EXPANSION_POLICY;
  return { mode: "research_context", service_area_model: context.service_area_model ?? "unknown" };
}

function marketIntentRuleAllowed(rule: ExpansionRule, policy: ExpansionPolicy): boolean {
  if (!rule.marketIntent || policy.mode === "legacy") return true;
  const { service_area_model: model } = policy;
  if (model === "state_based") return rule.marketIntent === "place";
  return model === "local" || model === "regional";
}

export interface QueryPortfolio {
  queries: PortfolioQuery[];
  provenance: QueryProvenance[];
  /** Highest expansion round reached so far (0 === seeds only). */
  round: number;
}

/** Hard bounds. Expansion can never run away, and every bound is reported. */
export const MAX_EXPANSION_ROUNDS = 3;
export const MAX_PORTFOLIO_QUERIES = 24;
/** Each expansion round's queries carry this fraction of their parent's weight. */
export const EXPANSION_WEIGHT_DECAY = 0.5;

/** Normalize query text: trim, collapse whitespace, lowercase. Deterministic. */
export function normalizeQueryText(value: string): string {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function queryId(index: number): string {
  return `q${index + 1}`;
}

/** Round weights so floating-point noise never perturbs the canonical digest. */
function roundWeight(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * Build the deterministic seed portfolio. Blank queries are dropped, duplicates
 * collapse to their first occurrence, and a missing/invalid weight defaults to 1.
 */
export function buildSeedPortfolio(seeds: SeedQueryInput[]): QueryPortfolio {
  return buildPortfolioFromSeeds(seeds.map((seed) => ({ seed, rule: "seed" })));
}

interface RuledSeed {
  seed: SeedQueryInput;
  rule: string;
  related_route_ids?: string[];
}

function buildPortfolioFromSeeds(seeds: RuledSeed[]): QueryPortfolio {
  const queries: PortfolioQuery[] = [];
  const provenance: QueryProvenance[] = [];
  const seen = new Set<string>();

  for (const { seed, rule, related_route_ids } of seeds) {
    const query = normalizeQueryText(seed.query);
    if (!query || seen.has(query)) continue;
    seen.add(query);
    const id = queryId(queries.length);
    const weight =
      typeof seed.weight === "number" && Number.isFinite(seed.weight) && seed.weight > 0
        ? roundWeight(seed.weight)
        : 1;
    queries.push({ query_id: id, query, intent: seed.intent, weight });
    provenance.push({
      query_id: id,
      query,
      origin: "seed",
      expansion_round: 0,
      rule,
      ...(related_route_ids ? { related_route_ids } : {}),
    });
  }

  return { queries, provenance, round: 0 };
}

/** Seeds a research context may contribute before expansion. */
export const MAX_RESEARCH_SEEDS = 12;
/** An offer × audience seed carries this fraction of an offer seed's weight. */
export const OFFER_AUDIENCE_WEIGHT = 0.5;

function contentTokens(value: string): string[] {
  return normalizeQueryText(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 3);
}

/** Routes whose declared purpose names every content word of the offer. */
function routesForOffer(
  offer: string,
  routes: CompetitiveLandscapeResearchContext["routes"],
): string[] {
  const offerTokens = contentTokens(offer);
  if (offerTokens.length === 0) return [];
  const ids: string[] = [];
  for (const route of routes) {
    const purpose = new Set(contentTokens(route.purpose));
    if (offerTokens.every((token) => purpose.has(token))) ids.push(route.route_id);
  }
  return ids;
}

export interface ResearchSeedPortfolio {
  portfolio: QueryPortfolio;
  dropped_seeds: DroppedSeedRecord[];
}

/**
 * Build the seed portfolio from a research context (F-003). Seeds derive only
 * from the client's own offers, then offer × audience pairs, in declaration
 * order, capped at MAX_RESEARCH_SEEDS; caller seeds follow. There is no
 * keyword list. A caller seed equal to a route's navigation label is dropped
 * and recorded, because a navigation label ("About", "Contact", "Services")
 * is site furniture, not a market query.
 */
export function buildResearchSeedPortfolio(
  context: CompetitiveLandscapeResearchContext,
  callerSeeds: SeedQueryInput[] = [],
): ResearchSeedPortfolio {
  // Derived seeds are the client's declared offers: kept even when a page is
  // labelled with the same words. Caller seeds are checked against the labels.
  const seen = new Set<string>();
  const accepted: RuledSeed[] = [];
  for (const entry of deriveContextSeeds(context)) {
    if (accepted.length >= MAX_RESEARCH_SEEDS) break;
    const query = normalizeQueryText(entry.seed.query);
    if (seen.has(query)) continue;
    seen.add(query);
    accepted.push(entry);
  }
  const callers = acceptCallerSeeds(callerSeeds, seen, navigationLabels(context.routes));
  return {
    portfolio: buildPortfolioFromSeeds([...accepted, ...callers.accepted]),
    dropped_seeds: callers.dropped,
  };
}

/** Normalised navigation label → the first route carrying it. */
/**
 * Words a navigation label carries that do not change what it names
 * ("Contact Us", "About Our Company Page"). Normalisation only: this is not a
 * keyword list and nothing here is ever searched.
 */
const LABEL_FILLER_WORDS = new Set([
  "a",
  "an",
  "and",
  "the",
  "of",
  "to",
  "for",
  "our",
  "us",
  "we",
  "me",
  "my",
  "your",
  "page",
]);

/** Deterministic singular form of one lower-case word. */
function singular(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:ss|x|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/**
 * What a navigation label names, independent of case, punctuation, filler
 * words, word order and singular/plural: the sorted set of its remaining
 * words. Two phrases are the same label only when their signatures are equal,
 * so an offer that merely contains a label word ("contact center CRM
 * transformation" against "Contact") is a different phrase.
 */
export function labelSignature(text: string): string | null {
  const words = normalizeQueryText(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !LABEL_FILLER_WORDS.has(word))
    .map(singular);
  return words.length > 0 ? [...new Set(words)].sort(byCodeUnit).join(" ") : null;
}

/** Navigation-label signature → the first route carrying it. */
function navigationLabels(
  routes: CompetitiveLandscapeResearchContext["routes"],
): Map<string, string> {
  const labels = new Map<string, string>();
  for (const route of routes) {
    const signature = labelSignature(route.label ?? "");
    if (signature && !labels.has(signature)) labels.set(signature, route.route_id);
  }
  return labels;
}

/** Offers in declaration order, then every offer × audience pair. */
function deriveContextSeeds(context: CompetitiveLandscapeResearchContext): RuledSeed[] {
  const offers = context.offers.map(normalizeQueryText).filter(Boolean);
  const audience = context.audience.map(normalizeQueryText).filter(Boolean);
  const offerSeeds: RuledSeed[] = offers.map((offer) => ({
    seed: { query: offer, intent: "commercial", weight: 1 },
    rule: "offer",
    related_route_ids: routesForOffer(offer, context.routes),
  }));
  const pairSeeds: RuledSeed[] = offers.flatMap((offer) =>
    audience.map((who) => ({
      seed: {
        query: `${offer} for ${who}`,
        intent: "commercial" as const,
        weight: OFFER_AUDIENCE_WEIGHT,
      },
      rule: "offer_audience",
      related_route_ids: routesForOffer(offer, context.routes),
    })),
  );
  return [...offerSeeds, ...pairSeeds];
}

/** Caller seeds not already searched; a navigation label is dropped and recorded. */
function acceptCallerSeeds(
  callerSeeds: SeedQueryInput[],
  seen: Set<string>,
  labels: Map<string, string>,
): { accepted: RuledSeed[]; dropped: DroppedSeedRecord[] } {
  const accepted: RuledSeed[] = [];
  const dropped: DroppedSeedRecord[] = [];
  for (const seed of callerSeeds) {
    const query = normalizeQueryText(seed.query);
    if (!query || seen.has(query)) continue;
    seen.add(query);
    const signature = labelSignature(query);
    const routeId = signature ? labels.get(signature) : undefined;
    if (routeId === undefined) accepted.push({ seed, rule: "seed" });
    else dropped.push({ query, reason: "navigation_label", route_id: routeId });
  }
  return { accepted, dropped };
}

interface ExpansionRule {
  rule: string;
  intent: QueryIntent;
  /**
   * Market-intent rules assume a client who serves a `place`, or further a
   * `local_trade` found close by (a contractor, "near me"). They run only where
   * the expansion policy allows.
   */
  marketIntent?: "place" | "local_trade";
  /** Returns the expanded query text, or null when the rule does not apply. */
  derive(parent: PortfolioQuery, market: MarketContext): string | null;
}

/**
 * Expansion dimensions, applied in this exact order. Every rule is a pure
 * function of a seed query plus the supplied market context — nothing is
 * invented from outside the request.
 */
const EXPANSION_ROUNDS: ReadonlyArray<readonly ExpansionRule[]> = [
  // Round 1 — operating-company variants. Surfaces companies rather than
  // informational pages for the same service.
  [
    { rule: "company_variant", intent: "commercial", derive: (p) => `${p.query} company` },
    {
      rule: "contractor_variant",
      intent: "commercial",
      marketIntent: "local_trade",
      derive: (p) => `${p.query} contractor`,
    },
    { rule: "services_variant", intent: "commercial", derive: (p) => `${p.query} services` },
  ],
  // Round 2 — geography, from the market context the caller supplied.
  [
    {
      rule: "location_variant",
      intent: "local",
      marketIntent: "place",
      // As a person writes it ("tennessee"), not as the provider names it
      // ("Tennessee,United States"), and not twice.
      derive: (p, market) => {
        const place = searchPlaceName(market.location_name ?? market.country);
        return place && !p.query.includes(place) ? `${p.query} ${place}` : null;
      },
    },
    {
      rule: "near_me_variant",
      intent: "local",
      marketIntent: "local_trade",
      derive: (p) => `${p.query} near me`,
    },
  ],
  // Round 3 — transactional/commercial-investigation intent.
  [
    { rule: "cost_variant", intent: "transactional", derive: (p) => `${p.query} cost` },
    { rule: "quote_variant", intent: "transactional", derive: (p) => `${p.query} quote` },
    { rule: "best_variant", intent: "commercial", derive: (p) => `best ${p.query}` },
  ],
];

/**
 * The next round with at least one rule the policy allows. A round whose every
 * rule the policy refuses is skipped, not treated as exhausted, so the later
 * intent-neutral round still runs. Under the legacy policy no round is ever
 * empty, so legacy behaviour is unchanged.
 */
function nextAllowedRound(
  currentRound: number,
  policy: ExpansionPolicy,
): { round: number; rules: readonly ExpansionRule[] } | null {
  for (let round = currentRound + 1; round <= MAX_EXPANSION_ROUNDS; round += 1) {
    const rules = (EXPANSION_ROUNDS[round - 1] ?? []).filter((rule) =>
      marketIntentRuleAllowed(rule, policy),
    );
    if (rules.length > 0) return { round, rules };
  }
  return null;
}

function gatingProvenance(policy: ExpansionPolicy): Pick<QueryProvenance, "service_area_model"> {
  return policy.mode === "research_context"
    ? { service_area_model: policy.service_area_model }
    : {};
}

/**
 * Expand the portfolio by exactly one round. Returns the same portfolio object
 * shape with the round's queries appended, capped at MAX_PORTFOLIO_QUERIES.
 * Returns `null` when no further expansion is possible (round ceiling reached,
 * query ceiling reached, or the round produced nothing new).
 */
export function expandPortfolio(
  portfolio: QueryPortfolio,
  market: MarketContext,
  policy: ExpansionPolicy = LEGACY_EXPANSION_POLICY,
): QueryPortfolio | null {
  if (portfolio.queries.length >= MAX_PORTFOLIO_QUERIES) return null;

  const next = nextAllowedRound(portfolio.round, policy);
  if (!next) return null;
  const { round: nextRound, rules } = next;

  // Only SEED queries parent an expansion — expansions never compound, which is
  // what keeps the growth linear and the ceiling meaningful.
  const seedIds = new Set(
    portfolio.provenance.filter((entry) => entry.origin === "seed").map((entry) => entry.query_id),
  );
  const parents = portfolio.queries.filter((query) => seedIds.has(query.query_id));

  const queries = [...portfolio.queries];
  const provenance = [...portfolio.provenance];
  const seen = new Set(queries.map((query) => query.query));
  let added = 0;

  for (const rule of rules) {
    for (const parent of parents) {
      if (queries.length >= MAX_PORTFOLIO_QUERIES) break;
      const derived = normalizeQueryText(rule.derive(parent, market) ?? "");
      if (!derived || seen.has(derived)) continue;
      seen.add(derived);
      const id = queryId(queries.length);
      queries.push({
        query_id: id,
        query: derived,
        intent: rule.intent,
        weight: roundWeight(parent.weight * EXPANSION_WEIGHT_DECAY ** nextRound),
      });
      provenance.push({
        query_id: id,
        query: derived,
        origin: "expansion",
        expansion_round: nextRound,
        rule: rule.rule,
        derived_from: parent.query,
        ...gatingProvenance(policy),
      });
      added += 1;
    }
  }

  if (added === 0) return null;
  return { queries, provenance, round: nextRound };
}
