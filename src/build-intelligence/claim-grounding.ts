/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Deterministic content grounding (ZERO LLM, ZERO tokens).
 *
 * Semantic validation is secondary authority — it can never rescue content that
 * fails here. These checks answer questions that do not need a model:
 *
 *   - Does the prose assert a factual claim (a duration, a count, a price, a
 *     credential, a warranty, an availability promise) that the contract's
 *     VerifiedBusinessFacts do not support?
 *   - Does it repeat a claim the contract explicitly forbids?
 *   - Does it still contain placeholder or empty filler content?
 *   - Are the contract's required topics and entities actually represented?
 *   - Are the contract's proof_requirements guidance rather than a demand for
 *     customer-facing words? (They are; evidence is judged semantically.)
 *
 * The canonical regression this exists to stop: prose claiming "decades of
 * experience" when the verified fact says a different, smaller number of years.
 * The number in the prose must be a number the facts actually contain.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  isSpecFactVerbatim,
  normalizeRenderedText,
  type PageContentContractRoute,
  type SpecFactIndex,
  type StructuredContentRoute,
  specFactIndex,
  type VerifiedBusinessFact,
  withoutSpecFactSentences,
} from "@quantum-l9/bot-interop";

function collectSectionProse(section: StructuredContentRoute["sections"][number]): string {
  const parts: string[] = [];
  if (section.eyebrow) parts.push(section.eyebrow);
  if (section.heading) parts.push(section.heading);
  if (section.subheading) parts.push(section.subheading);
  if (section.cta) parts.push(section.cta.label, section.cta.action);
  for (const block of section.blocks) {
    if (block.kind === "paragraph") parts.push(block.text);
    else if (block.kind === "quote") {
      parts.push(block.text);
      if (block.attribution) parts.push(block.attribution);
    } else parts.push(...block.items);
  }
  return parts.join("\n");
}

/** Flatten every piece of author-visible prose in a generated route. */
export function collectRouteText(route: StructuredContentRoute): string {
  const parts: string[] = [route.metadata.title, route.metadata.description];
  for (const section of route.sections) {
    parts.push(collectSectionProse(section));
  }
  for (const faq of route.faqs) parts.push(faq.question, faq.answer);
  for (const link of route.internal_links) parts.push(link.anchor_text);
  return parts.join("\n");
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ");
}

/* ── Whole-word matching ─────────────────────────────────────────────────────
 * Every vocabulary check below matches a term as a whole word or token, never
 * as a substring: "licensed" is not in "unlicensed", "todo" is not in "Todos".
 * A boundary is only required at an end of the term that is itself a letter or
 * digit, so non-word markers ("{{", "[insert") still match where they start.
 */

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** A global pattern matching `term` as a whole word (case as given). */
export function wholeWordPattern(term: string, flags = "gu"): RegExp {
  const head = WORD_CHAR.test(term.charAt(0)) ? "(?<![\\p{L}\\p{N}])" : "";
  const tail = WORD_CHAR.test(term.charAt(term.length - 1)) ? "(?![\\p{L}\\p{N}])" : "";
  return new RegExp(
    `${head}${escapeRegExp(term)}${tail}`,
    flags.includes("u") ? flags : `${flags}u`,
  );
}

/** Whether `text` contains `term` as a whole word. */
export function containsWholeWord(text: string, term: string): boolean {
  return wholeWordPattern(term, "u").test(text);
}

/**
 * True when a fact value is a machine identifier rather than prose: snake_case,
 * or a single space-free token containing an underscore. Such a value has no
 * customer-facing rendering unless the contract supplies a human label.
 */
export function isIdentifierLikeFactValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) return false;
  return trimmed.includes("_");
}

/**
 * Whether `phrase` names a thing the client's verified facts name: it appears
 * whole, in the shared rendered-text normalization, inside a verified fact
 * value written as prose (the business name, a service line, an offer, a
 * stage, a product). An identifier-shaped value ("transparent_security_scope")
 * names nothing a visitor reads, so it never makes a phrase a named entity
 * (LIVE-F-9, c9-live-7 "security scope"). Callers pass the request's facts:
 * a business name or service is named site-wide, not per route.
 */
export function isNamedInFacts(phrase: string, facts: readonly VerifiedBusinessFact[]): boolean {
  const needle = normalizeRenderedText(phrase);
  if (!needle) return false;
  return facts.some((fact) =>
    (Array.isArray(fact.value) ? fact.value : [fact.value]).some(
      (value) =>
        typeof value === "string" &&
        !isIdentifierLikeFactValue(value) &&
        ` ${normalizeRenderedText(value)} `.includes(` ${needle} `),
    ),
  );
}

/**
 * Whether `text` carries `claim` as the forbidden-claim gate reads copy: the
 * whole claim, normalized, as whole words, regardless of negation. One
 * definition for the copy gate and the blueprint stage (LIVE-F-3 ruling 1).
 */
export function containsForbiddenClaim(text: string, claim: string): boolean {
  const normalized = normalize(claim);
  return normalized.trim().length > 0 && containsWholeWord(normalize(text), normalized);
}

/**
 * Copy with every sentence that restates a verified fact verbatim removed,
 * for the forbidden-claim gate only (LIVE-F-3 ruling 2, Campaign 8 D14): the
 * client's own fact may be restated word for word even when it contains a
 * phrase the route forbids ("... not a guaranteed result"). Matching is the
 * shared spec-fact helper the duplicate rules use (bot-interop
 * converged-rules), so "verbatim" means the same thing in every rule. Every
 * model-written sentence is kept unchanged and judged exactly as before.
 */
export function withoutVerifiedFactSentences(
  text: string,
  facts: readonly VerifiedBusinessFact[],
  claim: string,
): string {
  return withoutSpecFactSentences(text, verifiedFactIndexFor(facts, claim));
}

/**
 * The verified fact texts (whole values and their sentences, as the shared
 * spec-fact index holds them) that may exempt a sentence from one forbidden
 * claim: only those LONGER than the claim (LIVE-F-5). A fact whose whole text
 * is the claim itself ("Live demo") restates nothing beyond the claim, so a
 * heading "Live demo" or a paragraph "Live demo!" is the claim written as copy
 * and still fails. Lengths compare in the index's own normalization.
 */
export function verifiedFactIndexFor(
  facts: readonly VerifiedBusinessFact[],
  claim: string,
): SpecFactIndex {
  const values = facts.flatMap((fact) => (Array.isArray(fact.value) ? fact.value : [fact.value]));
  // A clause of a fact sentence restated as its own sentence is still the
  // client's words (AUD2-S7e): "Never guarantee a win." restates the last
  // clause of the stage-4 fact. Each ";"-separated clause is indexed too.
  const clauses = values.flatMap((value) =>
    typeof value === "string" && value.includes(";")
      ? value
          .split(";")
          .map((clause) => clause.trim())
          .filter(Boolean)
      : [],
  );
  const index = specFactIndex([...values, ...clauses]);
  const claimLength = normalizeRenderedText(claim).length;
  return { texts: new Set([...index.texts].filter((text) => text.length > claimLength)) };
}

/**
 * Sentence split of one single-line text. Mirrors the converged-rules split
 * (bot-interop sentencesOf, not exported) for text whose whitespace is already
 * collapsed, so rejoining with one space reproduces the text exactly.
 */
function sentencesOfLine(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/);
}

/**
 * Whether `span` lies inside a sentence of `text` that restates a verified
 * fact verbatim and is longer than the span: the sentences the forbidden-claim
 * gate exempts (LIVE-F-3, LIVE-F-5). A sentence that is only the span (a bare
 * "Live demo" fact) is not one.
 */
export function isInsideVerbatimFactSentence(
  text: string,
  span: string,
  facts: readonly VerifiedBusinessFact[],
): boolean {
  const needle = normalizeRenderedText(span);
  if (!needle) return false;
  const index = specFactIndex(facts.map((fact) => fact.value));
  if (index.texts.size === 0) return false;
  return text.split("\n").some((line) =>
    sentencesOfLine(line.replace(/\s+/g, " ").trim()).some((sentence) => {
      const normalized = normalizeRenderedText(sentence);
      return (
        normalized.length > needle.length &&
        normalized.includes(needle) &&
        isSpecFactVerbatim(sentence, index)
      );
    }),
  );
}

/**
 * Apply `edit` to each model-written sentence of a single-line text, leaving
 * every sentence that restates an indexed verified fact verbatim exactly as
 * written (LIVE-F-5: the remediation scrub never rewrites the client's words).
 */
export function mapModelWrittenSentences(
  text: string,
  index: SpecFactIndex,
  edit: (sentence: string) => string,
): string {
  if (index.texts.size === 0) return edit(text);
  if (isSpecFactVerbatim(text, index)) return text;
  return sentencesOfLine(text)
    .map((sentence) => (isSpecFactVerbatim(sentence, index) ? sentence : edit(sentence)))
    .join(" ");
}

/* ── Verified URLs ───────────────────────────────────────────────────────────
 * A URL whose host is one of the verified business facts (the business's own
 * site, booking page, …) is a verified fact restated, not a claim and not
 * build mechanics. Every other URL stays in the text and is checked as prose.
 */

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"')\]]+/gi;
const HOST_PATTERN = /^(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]|$)/i;

const TRAILING_PUNCTUATION: ReadonlySet<string> = new Set([".", ",", ";", ":", "!", "?"]);

/** `value` without trailing sentence punctuation — a linear scan, no regex backtracking. */
function trimTrailingPunctuation(value: string): string {
  let end = value.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(value.charAt(end - 1))) end -= 1;
  return value.slice(0, end);
}

function hostOf(value: string): string | undefined {
  return HOST_PATTERN.exec(trimTrailingPunctuation(value.trim()))?.[1]?.toLowerCase();
}

/** Hosts named by a verified fact value that is a URL or a bare domain. */
export function verifiedUrlHosts(facts: VerifiedBusinessFact[]): Set<string> {
  const hosts = new Set<string>();
  for (const fact of facts) {
    for (const value of Array.isArray(fact.value) ? fact.value : [fact.value]) {
      if (typeof value !== "string") continue;
      for (const token of value.split(/\s+/)) {
        if (!/[a-z0-9-]\.[a-z]{2,}/i.test(token)) continue;
        const host = hostOf(token);
        if (host) hosts.add(host);
      }
    }
  }
  return hosts;
}

/** `text` with every URL whose host is verified replaced by a space. */
export function stripVerifiedUrls(text: string, hosts: ReadonlySet<string>): string {
  if (hosts.size === 0) return text;
  return text.replace(URL_PATTERN, (url) => {
    const host = hostOf(url);
    return host && hosts.has(host) ? " " : url;
  });
}

/** Every URL in `text`, whatever its host. */
export function withoutUrls(text: string): string {
  return text.replace(URL_PATTERN, " ");
}

/* ── Claim context ───────────────────────────────────────────────────────────
 * A credential, warranty or availability word is a claim about the business
 * only when the business asserts it. Two narrow readings are not assertions:
 *   - negated: "We do not offer a warranty", "We cannot guarantee a time".
 *     The negator must sit in the same clause, at most three words before the
 *     token, and must not be a "not only" / "not just" intensifier.
 *   - hedged availability: "same day when the schedule allows" promises
 *     nothing. Only availability tokens accept a hedge; a hedged warranty or
 *     licence is still a claim.
 * Everything else — including every invented credential — still fails.
 */

const NEGATORS: ReadonlySet<string> = new Set([
  "not",
  "no",
  "never",
  "cannot",
  "can't",
  "cant",
  "don't",
  "dont",
  "doesn't",
  "won't",
  "isn't",
  "aren't",
  "without",
  "nor",
]);

/** Words after a negator that turn it into an intensifier, not a negation. */
const NEGATION_RELEASERS: ReadonlySet<string> = new Set([
  "only",
  "just",
  "merely",
  "simply",
  "one",
  "doubt",
  "question",
  "matter",
]);

const NEGATION_WINDOW_WORDS = 3;

/** Whether the token starting at `index` of `text` is negated in its clause. */
export function isNegatedAt(text: string, index: number): boolean {
  const clauseStart = Math.max(
    ...[".", "!", "?", ";", ":", ",", "\n", "\u2014"].map((mark) =>
      text.lastIndexOf(mark, index - 1),
    ),
  );
  const window = text
    .slice(clauseStart + 1, index)
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}']/gu, ""))
    .filter(Boolean)
    .slice(-NEGATION_WINDOW_WORDS);
  return window.some(
    (word, position) => NEGATORS.has(word) && !NEGATION_RELEASERS.has(window[position + 1] ?? ""),
  );
}

/** Availability tokens: the only claims a scheduling hedge neutralizes. */
export const AVAILABILITY_CLAIM_TOKENS: readonly string[] = [
  "24/7",
  "same-day",
  "same day",
  "emergency service",
];

const AVAILABILITY_HEDGE =
  /\b(?:when|if|where|whenever) (?:the |our )?(?:schedule|calendar|availability) (?:allows|permits)\b|\b(?:when|where|whenever) possible\b|\bif available\b|\bsubject to availability\b|\b(?:when|if) we can\b/;

function sentenceAround(text: string, index: number): string {
  const start = Math.max(...[".", "!", "?", "\n"].map((mark) => text.lastIndexOf(mark, index - 1)));
  const ends = [".", "!", "?", "\n"]
    .map((mark) => text.indexOf(mark, index))
    .filter((position) => position >= 0);
  return text.slice(start + 1, ends.length > 0 ? Math.min(...ends) : text.length);
}

/** Whether a whole-word occurrence of `token` in `text` asserts it. */
function assertsClaimToken(text: string, token: string): boolean {
  for (const match of text.matchAll(wholeWordPattern(token))) {
    const index = match.index ?? 0;
    if (isNegatedAt(text, index)) continue;
    if (
      AVAILABILITY_CLAIM_TOKENS.includes(token) &&
      AVAILABILITY_HEDGE.test(sentenceAround(text, index))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/** Everything the contract's verified facts actually assert, as one corpus. */
export function buildFactCorpus(facts: VerifiedBusinessFact[]): string {
  const parts: string[] = [];
  for (const fact of facts) {
    parts.push(fact.key);
    if (Array.isArray(fact.value)) parts.push(...fact.value.map(String));
    else parts.push(String(fact.value));
  }
  return normalize(parts.join(" | "));
}

/**
 * Every distinct number a verified fact VALUE states. A fact key is an
 * identifier, not an assertion: "stage_4_close_deals" grounds no "4 clients"
 * (AUD2-S8), so keys are left out.
 */
export function factNumbers(facts: VerifiedBusinessFact[]): Set<string> {
  const numbers = new Set<string>();
  const values = facts.flatMap((fact) =>
    (Array.isArray(fact.value) ? fact.value : [fact.value]).map(String),
  );
  for (const match of normalize(values.join(" | ")).matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    numbers.add(match[0].replaceAll(",", ""));
  }
  return numbers;
}

/**
 * Quantified claim patterns. Each match yields a number that MUST appear in the
 * verified facts — the category is what makes the number a factual assertion
 * rather than incidental prose.
 */
/**
 * Words that make "N years" a statement about the business's own tenure
 * ("over 20 years of experience", "we have served Dallas for 12 years"), as
 * opposed to a fact about the world ("a tank older than 10 years"). Scoped
 * the way the warranty and response-time patterns already are.
 */
const TENURE_CONTEXT =
  /\b(?:experience[ds]?|in business|serving|served|in the (?:trade|industry|field|business)|family[- ]owned|operating|established|founded|track record|we(?:'ve| have| had)|our (?:team|crew|company|business|technicians?|founder|owner|family))\b/;

/** Characters either side of a match that its context may come from. */
const CLAIM_CONTEXT_CHARS = 40;

const QUANTIFIED_CLAIM_PATTERNS: ReadonlyArray<{
  category: string;
  pattern: RegExp;
  /** When set, a match is a claim only when its sentence window matches. */
  context?: RegExp;
}> = [
  {
    category: "years of experience",
    pattern: /\b(\d{1,4})(?:\s*\+)?\s*(?:years?|yrs?)\b/g,
    context: TENURE_CONTEXT,
  },
  {
    category: "founding year",
    pattern: /\b(?:since|established(?: in)?|founded(?: in)?)\s+(\d{4})\b/g,
  },
  {
    category: "completed work volume",
    pattern:
      /\b(\d{1,3}(?:,\d{3})*|\d+)(?:\s*\+)?\s*(?:(?:project|job|install(?:ation)?|roof|home|customer|client)s?|properties|families)\b/g,
  },
  {
    category: "team size",
    pattern: /\b(\d{1,4})(?:\s*\+)?\s*(?:(?:employee|crew|technician|installer)s?|staff)\b/g,
  },
  {
    category: "response time",
    pattern:
      // "5 days a week" is opening frequency, not a response time. The
      // response word must be in the same clause: "a 30-minute call; we send a
      // written response" states a meeting length, not a response time
      // (AUD2-S7d), so the lookahead stops at ";" and "," as well as ".".
      /\b(\d{1,3})[- ]?(?:minute|hour|day)s?\b(?!\s*(?:a|an|per|each|every)\s+(?:week|month|year)\b)(?=[^.;,]{0,40}\b(?:response|arrival|callback|call back|on[- ]site|service)\b)/g,
  },
  { category: "warranty term", pattern: /\b(\d{1,3})[- ]?year\b(?=[^.]{0,30}\bwarrant)/g },
  { category: "price", pattern: /\$\s?(\d[\d,]*(?:\.\d{2})?)/g },
  { category: "rating", pattern: /\b(\d(?:\.\d)?)\s*(?:-|\s)?star\b/g },
];

/**
 * Magnitude phrases that assert scale without a number. They can never be
 * corroborated by a number, so the phrase itself must appear in the facts.
 */
export const MAGNITUDE_PHRASES: readonly string[] = [
  "decades of experience",
  "decades of",
  "generations of",
  "hundreds of",
  "thousands of",
  "countless",
  "years of experience",
];

/**
 * Credential, warranty, and availability claims. Each must be corroborated by
 * the verified facts containing the same token — these are precisely the
 * categories a model will otherwise invent.
 */
export const CREDENTIAL_CLAIM_TOKENS: readonly string[] = [
  "licensed",
  "bonded",
  "insured",
  "certified",
  "certification",
  "accredited",
  "award-winning",
  "award winning",
  "warranty",
  "warranties",
  "guarantee",
  "guaranteed",
  "money-back",
  "24/7",
  "same-day",
  "same day",
  "emergency service",
  "free estimate",
  "free inspection",
  "no obligation",
  "financing available",
];

/** Content that was never actually written. */
export const PLACEHOLDER_MARKERS: readonly string[] = [
  "lorem ipsum",
  "todo",
  "tbd",
  "{{",
  "[insert",
  "<insert",
  "placeholder",
  "your company name",
  "coming soon",
  "xxxx",
];

/**
 * How a placeholder marker is matched: `token` — a whole word anywhere in the
 * route's prose; `whole_value` — the entire value of one prose field (e.g. a
 * heading that is just "N/A"). The shared marker list (the union of SEO-Bot's
 * and Website-Bot's markers, each typed this way) replaces
 * PLACEHOLDER_MARKER_RULES when lane X-1 publishes it in bot-interop.
 */
export type PlaceholderMatch = "token" | "whole_value";

export interface PlaceholderMarkerRule {
  marker: string;
  match: PlaceholderMatch;
}

/** The local marker list, every marker matched as a token. */
export const PLACEHOLDER_MARKER_RULES: readonly PlaceholderMarkerRule[] = PLACEHOLDER_MARKERS.map(
  (marker) => ({ marker, match: "token" as const }),
);

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "your",
  "our",
  "are",
  "was",
  "you",
  "all",
  "any",
  "can",
  "has",
  "have",
  "into",
  "when",
  "what",
  "how",
  "why",
]);

/**
 * Reduce a token to a coarse stem so required-coverage checks tolerate ordinary
 * inflection ("roofing" satisfies "roof") without accepting a different word.
 */
function stem(token: string): string {
  for (const suffix of ["ing", "ers", "er", "ed", "es", "s"]) {
    if (token.endsWith(suffix) && token.length - suffix.length >= 4) {
      return token.slice(0, token.length - suffix.length);
    }
  }
  return token;
}

/**
 * The words a required topic or proof requirement obliges the copy to contain:
 * each significant token (longer than three letters, not a stopword, stemmed).
 * The phrase itself is never required, so its word order and any negation in
 * it ("no live demo claim") do not reach the copy; requirement-satisfiability.ts
 * reads the same tokens to decide what a requirement can force into copy.
 */
export function significantTokens(phrase: string): string[] {
  return significantWords(phrase).map(stem);
}

/** The significant words of a phrase, unstemmed, in the order significantTokens stems them. */
function significantWords(phrase: string): string[] {
  return normalize(phrase)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 3 && !STOPWORDS.has(token));
}

const IZE_SUFFIXES = [
  "izations",
  "isations",
  "ization",
  "isation",
  "izing",
  "ising",
  "ized",
  "ised",
  "izes",
  "ises",
  "ize",
  "ise",
];

/**
 * The comparison key both sides of a coverage check are reduced to (AUD2-S5):
 * "activities" and "activity", "prioritization" and "prioritize", "LLMs" and
 * "LLM" each share one key. A token covers the copy when some copy word has
 * the same key; substring matching still applies alongside, so this only
 * accepts inflections the one-sided stem missed.
 */
export function coverageKey(word: string): string {
  const token = word.toLowerCase();
  // An acronym plural: consonants only, then "s" ("llms", "crms").
  if (/^[b-df-hj-np-tv-z]{2,5}s$/.test(token)) return token.slice(0, -1);
  if (token.endsWith("ies") && token.length - 3 >= 3) return `${token.slice(0, -3)}y`;
  for (const suffix of IZE_SUFFIXES) {
    if (token.endsWith(suffix) && token.length - suffix.length >= 4) {
      return token.slice(0, token.length - suffix.length);
    }
  }
  return stem(token);
}

/** Whether the copy covers the phrase word whose stemmed token is `token`. */
function covers(
  haystack: string,
  copyKeys: ReadonlySet<string>,
  token: string,
  word: string,
): boolean {
  return haystack.includes(token) || copyKeys.has(coverageKey(word));
}

/**
 * A literal entity and the copy compared as the rendered page reads them
 * (AUD2-S7c): punctuation and case dropped by the shared rendered-text
 * normalization, and "&" read as "and", so "Enrich and Transform" matches
 * "Enrich & Transform" and "deal closing" matches "deal-closing". Words, their
 * order and their spelling still have to match.
 */
function entityKey(text: string): string {
  return ` ${normalizeRenderedText(text.replaceAll("&", " and "))} `.replace(/\s+/g, " ");
}

/** The coverage keys of every word in the copy. */
function coverageKeys(haystack: string): Set<string> {
  return new Set(
    haystack
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .map(coverageKey),
  );
}

/** The tokens of a phrase the copy does not cover, by substring or by coverage key. */
function uncoveredTokens(
  phrase: string,
  tokens: readonly string[],
  haystack: string,
  copyKeys: ReadonlySet<string>,
): string[] {
  const words = significantWords(phrase);
  return tokens.filter((token, index) => !covers(haystack, copyKeys, token, words[index] ?? token));
}

/**
 * Deterministic grounding verdict for one generated route. An empty
 * `unsupportedClaims` AND empty `failures` means the route is grounded.
 */
export interface GroundingVerdict {
  unsupportedClaims: string[];
  failures: string[];
}

/** The sentence-bounded window around a match that its context may come from. */
function claimContext(text: string, index: number, length: number): string {
  const sentence = sentenceAround(text, index);
  const sentenceStart = text.lastIndexOf(sentence, index);
  const at = index - Math.max(sentenceStart, 0);
  return sentence.slice(Math.max(0, at - CLAIM_CONTEXT_CHARS), at + length + CLAIM_CONTEXT_CHARS);
}

/**
 * Whether `text` (author case) contains a placeholder marker. Markers match as
 * whole words. "todo" is the English word in "our todo list"; as a marker it
 * is written TODO or "todo:". A run of four or more x's is a masked value.
 */
/**
 * Whether one placeholder rule hits the route: a token rule over the route's
 * joined prose, a whole-value rule against each prose field on its own.
 */
export function placeholderRuleHits(
  rule: PlaceholderMarkerRule,
  text: string,
  fields: readonly string[],
): boolean {
  if (rule.match === "whole_value") {
    const wanted = normalize(rule.marker).trim();
    return fields.some((field) => normalize(field).trim() === wanted);
  }
  return containsPlaceholderMarker(text, rule.marker);
}

export function containsPlaceholderMarker(text: string, marker: string): boolean {
  if (marker === "todo") {
    return wholeWordPattern("TODO", "u").test(text) || /(?<![\p{L}\p{N}])todo\s*:/iu.test(text);
  }
  if (marker === "xxxx") return /(?<![\p{L}\p{N}])x{4,}(?![\p{L}\p{N}])/iu.test(text);
  return wholeWordPattern(marker, "iu").test(normalize(text));
}

export function checkRouteGrounding(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
): GroundingVerdict {
  // A URL whose host is a verified fact is that fact restated, not prose.
  const text = stripVerifiedUrls(
    collectRouteText(route),
    verifiedUrlHosts(contractRoute.business_facts),
  );
  const haystack = normalize(text);
  const numbers = factNumbers(contractRoute.business_facts);

  const checklist = routeRequirementChecklist(contractRoute);
  const unsupportedClaims: string[] = [];
  const failures: string[] = [];
  const seen = new Set<string>();
  const flag = (claim: string): void => {
    if (seen.has(claim)) return;
    seen.add(claim);
    unsupportedClaims.push(claim);
  };

  // 1. Quantified factual claims — the asserted number must be a verified number.
  for (const { category, pattern, context } of QUANTIFIED_CLAIM_PATTERNS) {
    for (const match of haystack.matchAll(new RegExp(pattern.source, pattern.flags))) {
      const value = (match[1] ?? "").replaceAll(",", "");
      if (!value || numbers.has(value)) continue;
      if (context && !context.test(claimContext(haystack, match.index ?? 0, match[0].length))) {
        continue;
      }
      flag(
        `${route.route_id}: unsupported ${category} claim "${match[0].trim()}" — no verified fact asserts ${value}`,
      );
    }
  }

  // 2. Unquantified magnitude claims — the phrase itself must be verified.
  for (const phrase of checklist.ungrounded_magnitude_phrases) {
    if (containsWholeWord(haystack, phrase)) {
      flag(
        `${route.route_id}: unsupported magnitude claim "${phrase}" — no verified fact asserts it`,
      );
    }
  }

  // 3. Credential / warranty / availability claims — must be corroborated.
  //    A negated or hedged mention asserts nothing (see assertsClaimToken).
  for (const token of checklist.ungrounded_claim_tokens) {
    if (assertsClaimToken(haystack, token)) {
      flag(
        `${route.route_id}: unsupported credential/guarantee claim "${token}" — no verified fact asserts it`,
      );
    }
  }

  // 4. Explicitly forbidden claims from the contract.
  //    A sentence that restates a verified fact verbatim is the client's own
  //    words, not a claim the model made (ruling LIVE-F-3): it is left out of
  //    this check only. A model-written sentence fails as before, negated or not.
  //    Only a fact text longer than the claim exempts (LIVE-F-5).
  for (const forbidden of checklist.forbidden_claims) {
    const modelWritten = normalize(
      withoutVerifiedFactSentences(text, contractRoute.business_facts, forbidden),
    );
    if (containsWholeWord(modelWritten, normalize(forbidden))) {
      failures.push(`${route.route_id}: contains forbidden claim "${forbidden}"`);
    }
  }

  // 5. Placeholder / unwritten content.
  const fields = collectRouteText(route).split("\n");
  for (const rule of checklist.placeholder_marker_rules) {
    if (placeholderRuleHits(rule, text, fields)) {
      failures.push(`${route.route_id}: contains placeholder content "${rule.marker}"`);
    }
  }

  // 6. Empty or trivially short prose. An FAQ section renders the route-level
  //    faqs (the output contract puts Q&A ONLY there and lets the section carry
  //    `blocks: []`), so its substance counts the faqs it renders. A functional
  //    section (form, CTA band, map, contact details) has no prose floor
  //    (min_words 0, see isFunctionalContractSection). The 10-word floor
  //    itself is unchanged for every other section.
  const sectionRules = new Map(checklist.sections.map((entry) => [entry.section_id, entry]));
  const routeFaqProse = route.faqs.flatMap((faq) => [faq.question, faq.answer]);
  for (const section of route.sections) {
    const rules = sectionRules.get(section.section_id);
    const words = [
      ...section.blocks.flatMap((block) =>
        block.kind === "paragraph" || block.kind === "quote" ? [block.text] : block.items,
      ),
      ...(rules?.is_faq ? routeFaqProse : []),
    ]
      .join(" ")
      .trim();
    if (words.split(/\s+/).filter(Boolean).length < (rules?.min_words ?? SUBSTANCE_MIN_WORDS)) {
      failures.push(
        `${route.route_id}: section "${section.section_id}" has no substantive content`,
      );
    }
  }

  // 7. Quote attribution: a quote must name an external source that the
  //    contract's evidence (the verified facts) contains, never the business.
  // 8. Presentation limits: short fields the renderer shows as nav labels,
  //    uppercase eyebrows and buttons. A violation is reported with the exact
  //    field and word count — never truncated.
  // 9. Required topics and entities are actually represented.
  failures.push(
    ...checkQuoteAttributions(route, checklist.quote_attribution),
    ...checkPresentationLimits(route, checklist.presentation_limits),
    ...checkRequiredCoverage(route.route_id, checklist, haystack),
  );

  return { unsupportedClaims, failures };
}

/**
 * A contract section that renders the route-level FAQ: its component is the
 * FAQ component, or it carries the `faq` content slot. Website-Bot renders the
 * route `faqs` accordion inside that section.
 */
export function isFaqContractSection(
  section: PageContentContractRoute["sections"][number],
): boolean {
  // Converged rule (campaign 8): a section is an FAQ section if and only if
  // the contract's renderer for it is the faq renderer. Until the shared
  // contract carries that renderer (lane X-1), the component class or the
  // `faq` slot is the fallback.
  const renderer = (section as { renderer?: unknown }).renderer;
  if (typeof renderer === "string") return renderer.trim().toLowerCase() === "faq";
  return section.component_class.trim().toLowerCase() === "faq" || section.slots.includes("faq");
}

/**
 * Component classes whose section is purely functional — the renderer draws a
 * form, a CTA band, a map or contact details, not prose — so the 10-word
 * prose floor does not apply. Conservative local list, used until the
 * page-content contract carries an explicit functional marker (shared-contract
 * lane X-1); when a section carries a boolean `functional`, that wins.
 */
export const FUNCTIONAL_COMPONENT_CLASSES: ReadonlySet<string> = new Set([
  "form",
  "contact_form",
  "lead_form",
  "quote_form",
  "booking_form",
  "cta",
  "cta_band",
  "cta_banner",
  "final_cta",
  "map",
  "location_map",
  "service_area",
  "service_area_map",
  "contact_details",
  "contact_info",
  "confirmation",
]);

/** Whether a contract section is functional (no prose floor). */
export function isFunctionalContractSection(
  section: PageContentContractRoute["sections"][number],
): boolean {
  const marker = (section as { functional?: unknown }).functional;
  if (typeof marker === "boolean") return marker;
  const normalized = section.component_class
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return FUNCTIONAL_COMPONENT_CLASSES.has(normalized);
}

/** Section ids of the route's FAQ sections. */
export function faqSectionIds(contractRoute: PageContentContractRoute): Set<string> {
  return new Set(
    contractRoute.sections.filter(isFaqContractSection).map((section) => section.section_id),
  );
}

/**
 * Required entities, per contract section, exactly as the coverage check
 * matches them: literal, case-insensitive, whitespace-collapsed.
 */
export function requiredEntitiesBySection(
  contractRoute: PageContentContractRoute,
): Array<{ section_id: string; entities: string[] }> {
  return routeRequirementChecklist(contractRoute)
    .sections.map((section) => ({ section_id: section.section_id, entities: section.entities }))
    .filter((entry) => entry.entities.length > 0);
}

/* ── Requirement checklist: the ONE spec the validator and the prompt share ── */

/** Words a section must carry before it counts as substantive content. */
export const SUBSTANCE_MIN_WORDS = 10;

/**
 * Word limits for short fields, mirroring Website-Bot's blocking site-quality
 * checker (src/validation/site-quality/checks.ts), which is the rendering
 * authority. These are mirrored constants until the page-content contract
 * carries them from Website-Bot.
 */
export const PRESENTATION_LIMITS = {
  /** `internal_links[].anchor_text` renders as a nav label: nav-label-run-on, at most 5 words. */
  anchor_text: 5,
  /**
   * `sections[].eyebrow` renders UPPERCASE: isTitleCaseRunOn flags 6+ letter
   * tokens without sentence punctuation when ≥85% are capitalized, and
   * uppercase always counts as capitalized — so at most 5 words.
   */
  eyebrow: 5,
  /** `sections[].cta.label` renders as a non-link control (button): at most 8 words. */
  cta_label: 8,
} as const;

export type PresentationLimits = { readonly [K in keyof typeof PRESENTATION_LIMITS]: number };

/** Whitespace-separated words, as the renderer's checker counts them. */
export function presentationWordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function checkPresentationLimits(
  route: StructuredContentRoute,
  limits: PresentationLimits,
): string[] {
  const failures: string[] = [];
  const over = (field: string, text: string | undefined, limit: number): void => {
    if (text === undefined) return;
    const words = presentationWordCount(text);
    if (words > limit) {
      failures.push(`${route.route_id}: ${field} has ${words} words (limit ${limit})`);
    }
  };
  route.internal_links.forEach((link, index) => {
    over(`internal_links[${index}].anchor_text`, link.anchor_text, limits.anchor_text);
  });
  for (const section of route.sections) {
    over(`sections.${section.section_id}.eyebrow`, section.eyebrow, limits.eyebrow);
    over(`sections.${section.section_id}.cta.label`, section.cta?.label, limits.cta_label);
  }
  return failures;
}

/** A topic and the stemmed tokens the coverage check looks for, as substrings. */
export interface TokenRequirement {
  phrase: string;
  tokens: string[];
}

/** Every deterministic requirement one contract section imposes. */
export interface SectionRequirementChecklist {
  section_id: string;
  /** Renders the route-level faqs: its substance counts them. */
  is_faq: boolean;
  /** Form, CTA band, map or contact details: no prose floor (min_words 0). */
  is_functional: boolean;
  min_words: number;
  /** Must appear literally (case-insensitive, whitespace-collapsed). */
  entities: string[];
  /** Every token must appear (as a substring) somewhere in the route. */
  topics: Array<{ topic: string; tokens: string[] }>;
  /** Questions the section must answer (judged semantically). */
  questions: string[];
  /**
   * Proof obligations, as guidance for the writer and the semantic judge. They
   * are never token-covered: a proof asks for supporting evidence or applicable
   * proof, not for its own words in customer-facing copy.
   */
  proofs: string[];
}

/**
 * Every deterministic check the validator applies to one route, derived from
 * the contract. `checkRouteGrounding` and the generation/repair prompts both
 * read THIS object, so the prompt can never ask for less than the validator
 * checks. Proof requirements are guidance and are not deterministic checks.
 */
export interface RouteRequirementChecklist {
  route_id: string;
  section_ids: string[];
  sections: SectionRequirementChecklist[];
  internal_link_targets: string[];
  /** Links that must sit inside the body copy (bot-interop 1.12.0). */
  contextual_links: Array<{ target_route_id: string; purpose: string }>;
  /** Set when the contract states link placements: an anchor that says nothing then fails. */
  descriptive_anchors: boolean;
  metadata: { title: string[]; description: string[] };
  forbidden_claims: string[];
  placeholder_markers: readonly string[];
  /** How each placeholder marker is matched (token or whole field value). */
  placeholder_marker_rules: readonly PlaceholderMarkerRule[];
  /** Credential/guarantee tokens no verified fact grounds. */
  ungrounded_claim_tokens: string[];
  /** Magnitude phrases no verified fact grounds. */
  ungrounded_magnitude_phrases: string[];
  /** The only numbers a quantified claim may assert. */
  verified_numbers: string[];
  /** Word limits for short rendered fields (Website-Bot site-quality rules). */
  presentation_limits: PresentationLimits;
  /** Who a quote block may be attributed to (and who it never may be). */
  quote_attribution: QuoteAttributionRules;
}

/**
 * Quote attribution rules. A quote block is evidence of what someone else
 * said, so its attribution must name a source the contract's evidence (the
 * route's verified facts) contains, and never the business itself. QAP
 * canary10 shipped "The operational test is whether a team can follow through
 * …" attributed to "Quantum AI Partners methodology statement".
 */
export interface QuoteAttributionRules {
  /**
   * Word sequences of the verified facts that can name a quote's source (press,
   * awards, testimonials, clients, …). An attribution must be one of them, or a
   * whole-word run inside one. Other facts (delivery model, service area, …)
   * never name a source, so "remote" does not match "remote-first consulting".
   */
  sources: string[][];
  /**
   * Distinctive words of the business's own names. An attribution containing
   * any of them names the business, shortened or not ("Quantum AI").
   */
  self_name_words: string[];
  /** Words that make an attribution a self-reference, whoever it names. */
  self_reference_terms: readonly string[];
}

/** Attribution words that describe the business's own voice, not a source. */
export const QUOTE_SELF_REFERENCE_TERMS: readonly string[] = [
  "methodology",
  "statement",
  "philosophy",
  "manifesto",
  "principle",
  "principles",
  "approach",
  "our",
  "we",
  "us",
];

/** Verified facts that name the business itself. */
const BUSINESS_NAME_FACT_KEY =
  /(^|_)(company|business|brand|legal|trading|organization|organisation)?_?name$/;

/** Verified facts whose value can name a quote's source. */
const SOURCE_FACT_KEY =
  /press|media|publication|featured|mention|award|testimonial|review|quote|author|source|citation|endorse|client|customer|partner|certification|accreditation/;

/** Name words too generic to identify the business on their own. */
const GENERIC_NAME_WORDS = new Set(["and", "the", "for", "inc", "llc", "ltd", "corp", "group"]);

function wordsOf(value: string): string[] {
  return normalize(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function factValues(fact: VerifiedBusinessFact): string[] {
  return (Array.isArray(fact.value) ? fact.value : [fact.value]).map(String);
}

function quoteAttributionRules(facts: VerifiedBusinessFact[]): QuoteAttributionRules {
  const keyOf = (fact: VerifiedBusinessFact) => fact.key.trim().toLowerCase();
  return {
    sources: facts
      .filter((fact) => SOURCE_FACT_KEY.test(keyOf(fact)))
      .flatMap(factValues)
      .map(wordsOf)
      .filter((words) => words.length > 0),
    self_name_words: [
      ...new Set(
        facts
          .filter((fact) => BUSINESS_NAME_FACT_KEY.test(keyOf(fact)))
          .flatMap(factValues)
          .flatMap(wordsOf)
          .filter((word) => word.length >= 3 && !GENERIC_NAME_WORDS.has(word)),
      ),
    ],
    self_reference_terms: QUOTE_SELF_REFERENCE_TERMS,
  };
}

/** Whether `needle` occurs as a contiguous whole-word run in `haystack`. */
function containsWordRun(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    if (needle.every((word, offset) => haystack[start + offset] === word)) return true;
  }
  return false;
}

/** Why an attribution is not acceptable, or null when it is. */
export function quoteAttributionProblem(
  attribution: string | undefined,
  rules: QuoteAttributionRules,
): string | null {
  const words = wordsOf(attribution ?? "");
  if (words.length === 0) return "no attribution";
  if (words.some((word) => rules.self_name_words.includes(word))) {
    return "names the business itself";
  }
  const term = rules.self_reference_terms.find((candidate) => words.includes(candidate));
  if (term) return `is a self-reference ("${term}")`;
  // The source is the name before any role or affiliation ("Jane Doe, VP at X").
  const source = wordsOf((attribution ?? "").split(",")[0] ?? "");
  const named = (candidate: string[]) =>
    rules.sources.some((fact) => containsWordRun(fact, candidate));
  if (!named(words) && !named(source)) return "is not in the contract's evidence";
  return null;
}

function checkQuoteAttributions(
  route: StructuredContentRoute,
  rules: QuoteAttributionRules,
): string[] {
  const failures: string[] = [];
  for (const section of route.sections) {
    section.blocks.forEach((block, index) => {
      if (block.kind !== "quote") return;
      const problem = quoteAttributionProblem(block.attribution, rules);
      if (problem) {
        failures.push(
          `${route.route_id}: quote at sections.${section.section_id}.blocks[${index}] has an unsupported attribution "${block.attribution ?? ""}" (${problem})`,
        );
      }
    });
  }
  return failures;
}

export function routeRequirementChecklist(
  contractRoute: PageContentContractRoute,
): RouteRequirementChecklist {
  const corpus = buildFactCorpus(contractRoute.business_facts);
  return {
    route_id: contractRoute.route_id,
    section_ids: contractRoute.sections.map((section) => section.section_id),
    sections: contractRoute.sections.map((section) => ({
      section_id: section.section_id,
      is_faq: isFaqContractSection(section),
      is_functional: !isFaqContractSection(section) && isFunctionalContractSection(section),
      min_words:
        !isFaqContractSection(section) && isFunctionalContractSection(section)
          ? 0
          : SUBSTANCE_MIN_WORDS,
      entities: section.content_requirements.entities.filter((entity) => normalize(entity)),
      topics: section.content_requirements.topics
        .filter((topic) => normalize(topic))
        .map((topic) => ({ topic, tokens: significantTokens(topic) }))
        .filter((entry) => entry.tokens.length > 0),
      questions: [...section.content_requirements.questions],
      proofs: (section.proof_requirements ?? []).map((proof) => proof.trim()).filter(Boolean),
    })),
    internal_link_targets: contractRoute.internal_link_requirements.map(
      (link) => link.target_route_id,
    ),
    descriptive_anchors: contractRoute.internal_link_requirements.some(
      (link) => link.placement !== undefined,
    ),
    contextual_links: contractRoute.internal_link_requirements
      .filter((link) => link.placement === "contextual")
      .map((link) => ({ target_route_id: link.target_route_id, purpose: link.purpose })),
    metadata: {
      title: [...contractRoute.metadata_requirements.title],
      description: [...contractRoute.metadata_requirements.description],
    },
    forbidden_claims: contractRoute.forbidden_claims.filter((claim) => normalize(claim)),
    placeholder_markers: PLACEHOLDER_MARKER_RULES.map((rule) => rule.marker),
    placeholder_marker_rules: PLACEHOLDER_MARKER_RULES,
    ungrounded_claim_tokens: CREDENTIAL_CLAIM_TOKENS.filter(
      (token) => !containsWholeWord(corpus, token),
    ),
    ungrounded_magnitude_phrases: MAGNITUDE_PHRASES.filter(
      (phrase) => !containsWholeWord(corpus, phrase),
    ),
    verified_numbers: [...factNumbers(contractRoute.business_facts)],
    presentation_limits: { ...PRESENTATION_LIMITS },
    quote_attribution: quoteAttributionRules(contractRoute.business_facts),
  };
}

/** Every kind of requirement failure the deterministic validator can emit. */
export type RequirementFailureKind =
  | "route_identity"
  | "unexpected_section"
  | "missing_section"
  | "missing_metadata"
  | "missing_internal_link"
  | "unsupported_quantified_claim"
  | "unsupported_magnitude_claim"
  | "unsupported_credential_claim"
  | "forbidden_claim"
  | "placeholder_content"
  | "thin_section"
  | "missing_entity"
  | "missing_topic"
  | "duplicate_content"
  | "heading_restated"
  | "build_mechanics_in_copy"
  | "internal_label"
  | "presentation_limit"
  | "unsupported_quote_attribution"
  | "contextual_link"
  | "generic_anchor"
  | "rendered_content_rule";

/** A validator message reduced to its kind and the exact subject it names. */
export interface ClassifiedRequirementFailure {
  kind: RequirementFailureKind;
  message: string;
  /** Section the failure is about, when the message names one. */
  section_id?: string;
  /** The exact phrase/term/target the message quotes. */
  subject?: string;
  /** For missing topics: the exact stemmed tokens the check did not find. */
  missing_tokens?: string[];
  /** For presentation limits: the field's word count and its limit. */
  word_count?: number;
  limit?: number;
}

/**
 * Patterns for every message the deterministic validator emits
 * (claim-grounding, content-validator structural checks, content-duplication).
 * The conformance test scans those modules' message templates and fails when
 * one does not match here — a new rule cannot ship without a checklist entry.
 */
export const REQUIREMENT_FAILURE_PATTERNS: ReadonlyArray<{
  kind: RequirementFailureKind;
  pattern: RegExp;
}> = [
  { kind: "route_identity", pattern: /: route_id does not match contract \(/ },
  { kind: "unexpected_section", pattern: /: unexpected section_id "([^"]*)" not in contract$/ },
  { kind: "missing_section", pattern: /: missing required section_id "([^"]*)"$/ },
  { kind: "missing_metadata", pattern: /: missing metadata\.(title|description)$/ },
  { kind: "missing_internal_link", pattern: /: missing required internal link to "([^"]*)"$/ },
  { kind: "unsupported_magnitude_claim", pattern: /: unsupported magnitude claim "([^"]*)"/ },
  {
    kind: "unsupported_credential_claim",
    pattern: /: unsupported credential\/guarantee claim "([^"]*)"/,
  },
  { kind: "unsupported_quantified_claim", pattern: /: unsupported [^"]+ claim "([^"]*)"/ },
  { kind: "forbidden_claim", pattern: /: contains forbidden claim "([^"]*)"$/ },
  { kind: "placeholder_content", pattern: /: contains placeholder content "([^"]*)"$/ },
  { kind: "thin_section", pattern: /: section "([^"]*)" has no substantive content$/ },
  { kind: "missing_entity", pattern: /: required entity "([^"]*)" is not represented$/ },
  {
    kind: "missing_topic",
    pattern: /: required topic "([^"]*)" is not covered \(missing: ([^)]*)\)$/,
  },
  { kind: "duplicate_content", pattern: /^DUPLICATE_CONTENT: / },
  { kind: "heading_restated", pattern: /^HEADING_RESTATED: / },
  { kind: "internal_label", pattern: /^INTERNAL_LABEL: / },
  { kind: "build_mechanics_in_copy", pattern: /^BUILD_MECHANICS_IN_COPY: .* says "([^"]*)"/ },
  { kind: "contextual_link", pattern: /^CONTEXTUAL_LINK: / },
  { kind: "generic_anchor", pattern: /^GENERIC_ANCHOR: / },
  {
    kind: "presentation_limit",
    pattern: /: (\S+) has (\S+) words \(limit (\S+)\)$/,
  },
  {
    kind: "unsupported_quote_attribution",
    pattern: /: quote at (\S+) has an unsupported attribution "(.*)" \(/,
  },
  {
    // The rendered checker's content rules, run upstream (rendered-content-findings.ts).
    kind: "rendered_content_rule",
    pattern:
      /^(RUN_ON_TEXT|CONTROLS_AS_COPY|BUSINESS_NAME_HEADING|WORD_FLOOR|CROSS_CLIENT_LITERAL|EMPTY_FAQ_ANSWER): /,
  },
];

const SECTION_SCOPED_KINDS: ReadonlySet<RequirementFailureKind> = new Set([
  "unexpected_section",
  "missing_section",
  "thin_section",
]);

/** Reduce one validator message to its kind and subject; undefined when unknown. */
export function classifyRequirementFailure(
  message: string,
): ClassifiedRequirementFailure | undefined {
  for (const { kind, pattern } of REQUIREMENT_FAILURE_PATTERNS) {
    const match = pattern.exec(message);
    if (!match) continue;
    const subject = match[1];
    const classified: ClassifiedRequirementFailure = { kind, message };
    if (subject !== undefined) {
      if (SECTION_SCOPED_KINDS.has(kind)) classified.section_id = subject;
      else classified.subject = subject;
    }
    if (kind === "presentation_limit") {
      classified.word_count = Number(match[2]);
      classified.limit = Number(match[3]);
    }
    if (kind === "missing_topic") {
      classified.missing_tokens = (match[2] ?? "")
        .split(",")
        .map((token) => token.trim())
        .filter(Boolean);
    }
    return classified;
  }
  return undefined;
}

/**
 * Required entities must appear literally; required topics must have every
 * significant token represented somewhere in the route (phrasing is the
 * writer's, coverage is the contract's).
 */
function checkRequiredCoverage(
  routeId: string,
  checklist: RouteRequirementChecklist,
  haystack: string,
): string[] {
  const failures: string[] = [];
  const reportedTopics = new Set<string>();
  const reportedEntities = new Set<string>();
  const copyKeys = coverageKeys(haystack);
  const renderedHaystack = entityKey(haystack);

  for (const section of checklist.sections) {
    for (const entity of section.entities) {
      const normalized = normalize(entity);
      if (reportedEntities.has(normalized)) continue;
      if (!haystack.includes(normalized) && !renderedHaystack.includes(entityKey(entity))) {
        reportedEntities.add(normalized);
        failures.push(`${routeId}: required entity "${entity}" is not represented`);
      }
    }
    for (const { topic, tokens } of section.topics) {
      const normalized = normalize(topic);
      if (reportedTopics.has(normalized)) continue;
      const missing = uncoveredTokens(topic, tokens, haystack, copyKeys);
      if (missing.length > 0) {
        reportedTopics.add(normalized);
        failures.push(
          `${routeId}: required topic "${topic}" is not covered (missing: ${missing.join(", ")})`,
        );
      }
    }
  }
  return failures;
}
