/**
 * Rendered content predicates both bots run (Campaign 9, LIVE-F-14; audit
 * finding AUD2-D3).
 *
 * Website-Bot's rendered checker judges model-written copy after SEO-Bot has
 * accepted it, where no repair can act. Every rendered rule whose suggested
 * direction is `content` therefore has a producer counterpart: SEO-Bot runs
 * the same predicate on the units it produced, inside its one bounded repair,
 * and the rendered checker keeps running it on the page. Each predicate here
 * is the rendered checker's own definition, moved, not restated: the checker
 * and the producer call the same function, so a route the producer accepts
 * cannot fail the rendered rule for the same text.
 *
 * Pure functions, no I/O. Words are counted with the rendered method
 * (converged-rules.ts, decision D1).
 */

import { RENDERED_CONTROL_LIMITS, RENDERED_RUN_ON_MINOR_WORDS } from "./content-rules.js";
import { countRenderedWords, normalizeRenderedText, renderedWords } from "./converged-rules.js";

/** Version of the rendered content predicates. Bump on any change below. */
export const RENDERED_CONTENT_RULES_VERSION = "1.0.0" as const;

/* ------------------------------------------------------------------ */
/* Tokens and shingles (the no-repeat rule's measurement)             */
/* ------------------------------------------------------------------ */

/**
 * Word shingles of a text, tokenized with the rendered method, so an
 * apostrophe stays inside its word ("client's" is one token) in both bots.
 * A text shorter than `size` words is one shingle of all its words.
 */
export function renderedShingles(value: string, size: number): Set<string> {
  const tokens = renderedWords(value);
  const set = new Set<string>();
  if (tokens.length < size) {
    if (tokens.length) set.add(tokens.join(" "));
    return set;
  }
  for (let index = 0; index + size <= tokens.length; index += 1)
    set.add(tokens.slice(index, index + size).join(" "));
  return set;
}

/** Jaccard similarity of two texts' rendered word shingles (0 when either is empty). */
export function renderedShingleJaccard(left: string, right: string, size: number): number {
  const a = renderedShingles(left, size);
  const b = renderedShingles(right, size);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/* ------------------------------------------------------------------ */
/* run-on-text                                                        */
/* ------------------------------------------------------------------ */

/**
 * Title-case run-on: a label sequence glued together with no sentence
 * punctuation ("Home Services About Us Contact Get A Free Quote"). Body copy
 * is judged from `RENDERED_CONTROL_LIMITS.prose_run_on_min_words` letter
 * tokens, a control's text from `control_run_on_min_words`.
 */
export function isTitleCaseRunOn(
  value: string,
  minWords: number = RENDERED_CONTROL_LIMITS.prose_run_on_min_words,
): boolean {
  const text = value.replace(/\s+/g, " ").trim();
  if (/[.!?,:;]/.test(text)) return false;
  const tokens = text.split(" ").filter((token) => /\p{L}/u.test(token));
  if (tokens.length < minWords) return false;
  const minor = new Set(RENDERED_RUN_ON_MINOR_WORDS);
  const capitalized = tokens.filter(
    (token) => /^\p{Lu}/u.test(token) || minor.has(token.toLowerCase()),
  ).length;
  return capitalized / tokens.length >= RENDERED_CONTROL_LIMITS.run_on_capitalized_ratio;
}

/* ------------------------------------------------------------------ */
/* controls-as-body-copy                                              */
/* ------------------------------------------------------------------ */

/** Labels longer than this many words are not matched as control labels. */
export const CONTROL_LABEL_MATCH_MAX_WORDS = 6;
/** A paragraph must match at least this many control labels. */
export const CONTROLS_AS_COPY_MIN_LABELS = 2;
/** Paragraphs shorter than this many words are never judged. */
export const CONTROLS_AS_COPY_MIN_WORDS = 4;
/** At most this share of the paragraph's words may be left after removing the labels. */
export const CONTROLS_AS_COPY_MAX_REST_RATIO = 0.25;

/**
 * The control labels a page's body copy is matched against: each control's
 * text normalized, de-duplicated, at most CONTROL_LABEL_MATCH_MAX_WORDS words,
 * longest first (so a longer label is removed before a label inside it).
 */
export function controlLabelsForMatching(controlTexts: readonly string[]): string[] {
  const labels = [
    ...new Set(
      controlTexts
        .map((text) => normalizeRenderedText(text))
        .filter((label) => label && label.split(" ").length <= CONTROL_LABEL_MATCH_MAX_WORDS),
    ),
  ];
  return labels.sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/** How many control labels a paragraph is made of, and the words left over. */
export function controlLabelCoverage(
  paragraph: string,
  labels: readonly string[],
): { matched: number; rest: string } {
  let rest = ` ${normalizeRenderedText(paragraph)} `;
  let matched = 0;
  for (const label of labels) {
    const needle = ` ${label} `;
    while (rest.includes(needle)) {
      rest = rest.replace(needle, " ");
      matched += 1;
    }
  }
  return { matched, rest };
}

/**
 * The old site's buttons pasted in as body copy: a paragraph that is mostly
 * the page's own control labels. `labels` comes from controlLabelsForMatching.
 * Returns how many labels it is made of, or 0 when it is copy. Fewer than two
 * distinct labels to match against means nothing can be judged.
 */
export function controlsAsBodyCopyMatches(paragraph: string, labels: readonly string[]): number {
  if (labels.length < CONTROLS_AS_COPY_MIN_LABELS) return 0;
  const { matched, rest } = controlLabelCoverage(paragraph, labels);
  const total = countRenderedWords(paragraph);
  if (
    matched >= CONTROLS_AS_COPY_MIN_LABELS &&
    total >= CONTROLS_AS_COPY_MIN_WORDS &&
    countRenderedWords(rest) / total <= CONTROLS_AS_COPY_MAX_REST_RATIO
  )
    return matched;
  return 0;
}

/* ------------------------------------------------------------------ */
/* heading-equals-business-name                                       */
/* ------------------------------------------------------------------ */

/**
 * An H1 or H2 outside the hero whose whole text is the business name: a
 * section heading the copy never wrote. `level` is the rendered heading level
 * (a section heading renders as an H2).
 */
export function isBusinessNameHeading(
  heading: { level: number; text: string; inHero: boolean },
  businessName: string,
): boolean {
  const business = normalizeRenderedText(businessName);
  return (
    business.length > 0 &&
    heading.level <= 2 &&
    !heading.inHero &&
    normalizeRenderedText(heading.text) === business
  );
}

/* ------------------------------------------------------------------ */
/* word-count-floor                                                   */
/* ------------------------------------------------------------------ */

/** A page at or above this share of its floor, but under it, is a warning; below it, a failure. */
export const WORD_FLOOR_WARN_RATIO = 0.8;

/**
 * The floor verdict for a page's main-text word count: "fail" below
 * WORD_FLOOR_WARN_RATIO of the floor, "warn" from there up to the floor, and
 * undefined at or above it.
 */
export function wordFloorVerdict(
  count: number,
  floor: number,
  warnRatio: number = WORD_FLOOR_WARN_RATIO,
): "fail" | "warn" | undefined {
  if (count >= floor) return undefined;
  return count >= floor * warnRatio ? "warn" : "fail";
}

/* ------------------------------------------------------------------ */
/* cross-client-literal                                               */
/* ------------------------------------------------------------------ */

/**
 * The literals of other clients' sites that `text` renders, as whole words
 * after rendered normalization. A literal the business's own name contains is
 * the client's own and never matches.
 */
export function crossClientLiteralsIn(
  text: string,
  literals: readonly string[],
  businessName: string,
): string[] {
  const business = normalizeRenderedText(businessName);
  const haystack = ` ${normalizeRenderedText(text)} `;
  return literals.filter((literal) => {
    const needle = normalizeRenderedText(literal);
    return needle.length > 0 && !business.includes(needle) && haystack.includes(` ${needle} `);
  });
}

/* ------------------------------------------------------------------ */
/* Producer counterparts of every `direction: content` rendered rule   */
/* ------------------------------------------------------------------ */

/**
 * How the producer answers a rendered rule:
 * - `shared_predicate`: SEO-Bot runs the predicate named in `predicate` from
 *   this module inside its bounded repair;
 * - `producer_check`: SEO-Bot has its own check with the same definition
 *   (named in `producer`);
 * - `not_reachable`: the rule cannot fire on producer output, for the reason
 *   given (the rendered rule still runs).
 */
export type ProducerCounterpart =
  | { kind: "shared_predicate"; predicate: string; producer: string }
  | { kind: "producer_check"; producer: string }
  | { kind: "not_reachable"; reason: string };

/**
 * One entry for every rendered rule whose direction is `content` (Website-Bot
 * src/validation/site-quality/finding-rules.json). Website-Bot's parity test
 * fails when a content rule has no entry here, so a new content rule cannot
 * ship without a producer counterpart or a stated reason it has none.
 */
export const RENDERED_CONTENT_RULE_COUNTERPARTS: Readonly<Record<string, ProducerCounterpart>> = {
  "duplicate-paragraph": {
    kind: "producer_check",
    producer: "SEO-Bot findContentReport: within-route near duplicate (DUPLICATE_CONTENT)",
  },
  "near-duplicate-paragraph": {
    kind: "producer_check",
    producer: "SEO-Bot findContentReport: within-route near duplicate (DUPLICATE_CONTENT)",
  },
  "cross-page-duplicate-paragraph": {
    kind: "producer_check",
    producer: "SEO-Bot findContentReport: exact repeat across routes (DUPLICATE_CONTENT)",
  },
  "cross-page-near-duplicate-paragraph": {
    kind: "producer_check",
    producer: "SEO-Bot findContentReport: near duplicate across routes (warning)",
  },
  "run-on-text": {
    kind: "shared_predicate",
    predicate: "isTitleCaseRunOn",
    producer: "SEO-Bot findContentReport: RUN_ON_TEXT on paragraph and control units",
  },
  "button-label-run-on": {
    kind: "producer_check",
    producer: "SEO-Bot claim-grounding: cta_label limit BUTTON_LABEL_MAX_WORDS",
  },
  "controls-as-body-copy": {
    kind: "shared_predicate",
    predicate: "controlsAsBodyCopyMatches",
    producer: "SEO-Bot findContentReport: CONTROLS_AS_COPY on paragraph units",
  },
  "empty-faq-answer": {
    kind: "producer_check",
    producer: "SEO-Bot findContentReport: EMPTY_FAQ_ANSWER on route FAQs",
  },
  // 1.9.0 (Campaign 10 F-008): Website-Bot's required-faq-missing fails a
  // route whose FAQ section renders no complete pair. SEO-Bot refuses the same
  // copy earlier: a section isFaqContractSection selects counts the route's
  // faqs as its substance, and no substantive content fails it.
  "required-faq-missing": {
    kind: "producer_check",
    producer:
      "SEO-Bot claim-grounding substance check: an FAQ section (isFaqContractSection) whose route faqs give no substantive content fails",
  },
  "heading-equals-business-name": {
    kind: "shared_predicate",
    predicate: "isBusinessNameHeading",
    producer: "SEO-Bot findContentReport: BUSINESS_NAME_HEADING on section headings",
  },
  "word-count-floor": {
    kind: "shared_predicate",
    predicate: "wordFloorVerdict",
    producer: "SEO-Bot findContentReport: WORD_FLOOR on the route's rendered copy",
  },
  "cross-client-literal": {
    kind: "shared_predicate",
    predicate: "crossClientLiteralsIn",
    producer: "SEO-Bot findContentReport: CROSS_CLIENT_LITERAL on every unit",
  },
  // 1.10.0: the page's search result. An empty title or description fails on both
  // sides. A shared one is a warning on both, so it buys no rewrite and discards
  // no accepted copy.
  "empty-title": {
    kind: "producer_check",
    producer: "SEO-Bot structured-content schema: metadata.title is non-empty",
  },
  "empty-description": {
    kind: "producer_check",
    producer: "SEO-Bot structured-content schema: metadata.description is non-empty",
  },
  "duplicate-title": {
    kind: "producer_check",
    producer: "SEO-Bot sharedMetadataWarnings: one title on several routes (warning)",
  },
  "duplicate-description": {
    kind: "producer_check",
    producer: "SEO-Bot sharedMetadataWarnings: one description on several routes (warning)",
  },
  "image-missing-alt": {
    kind: "not_reachable",
    reason:
      "images and their alt text are the template's, not copy the producer writes; warning only",
  },
};
