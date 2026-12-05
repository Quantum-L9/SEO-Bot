/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Structured-content duplication and copy-hygiene checks — deterministic,
 * evaluated on each generated route before it is accepted.
 *
 * The definition matches Website-Bot's rendered site-quality checker, so a
 * route accepted here does not fail there for the same reason:
 *   - near duplicate: two units of at least DUPLICATE_MIN_WORDS words whose
 *     word 3-shingle Jaccard similarity is at least DUPLICATE_SIMILARITY;
 *   - cross-page duplicate: the same (or near-same) unit on two routes.
 *
 * The QAP canary (qap-canary5) failed that checker with 13 findings: an H1
 * restated as a self-attributed quote, process-step paragraphs repeated on
 * three routes, and /contact copy that described the build ("verified HTTPS
 * lead endpoint", "invented contact details").
 *
 * Findings are repair evidence. Nothing here deletes or rewrites content.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  isInternalComponentLabel,
  type PageContentContractRoute,
  renderedWords,
  type SpecFactIndex,
  type StructuredContentRoute,
  specFactIndex,
  type VerifiedBusinessFact,
  withoutSpecFactSentences,
} from "@quantum-l9/bot-interop";
import {
  buildFactCorpus,
  isFaqContractSection,
  isFunctionalContractSection,
  stripVerifiedUrls,
  verifiedUrlHosts,
  withoutUrls,
} from "./claim-grounding.js";
import {
  type RenderedContentRuleInputs,
  renderedContentReport,
} from "./rendered-content-findings.js";
import { faqCoverageFindings } from "./structured-content-faq.js";

/** Units shorter than this are never compared (checker parity). */
export const DUPLICATE_MIN_WORDS = 8;
/** Word 3-shingle Jaccard similarity at or above which two units are duplicates. */
export const DUPLICATE_SIMILARITY = 0.6;
/** Shingle width, in words. */
const SHINGLE_WORDS = 3;

/**
 * Vocabulary that describes how the site is built rather than the business.
 * Matched as whole words. A term is allowed only when a verified business
 * fact uses it as a word (a developer tools client may genuinely sell
 * endpoints) — a fact's URL does not count, so a verified site URL never
 * licenses "https" in prose. A URL whose host is verified is removed from the
 * copy before the check, so it never fires on the business's own link.
 */
export const BUILD_MECHANICS_TERMS: readonly string[] = [
  "endpoint",
  "webhook",
  "https",
  "invented",
  "placeholder",
];

/** Copy that only frames or labels content; never body copy itself. */
type HeadingKind = "heading" | "subheading" | "eyebrow";
/** Copy a visitor reads as body text. */
type BodyKind = "paragraph" | "quote" | "item" | "faq_answer";

export interface ContentUnit {
  route_id: string;
  /** Where in the route, e.g. `sections.hero.blocks[1]` or `faqs[0].answer`. */
  location: string;
  kind: HeadingKind | BodyKind;
  text: string;
  /**
   * What renders the unit's section, when the route's contract was known:
   * `functional` (form, CTA band, map, contact details), `faq`, or `prose`.
   * Route-level FAQ answers are always `faq`. Absent when the caller did not
   * pass the contract; an absent role never relaxes a rule.
   */
  section_role?: SectionRole;
}

export type SectionRole = "functional" | "faq" | "prose";

const HEADING_KINDS: ReadonlySet<string> = new Set(["heading", "subheading", "eyebrow"]);

export function isHeadingUnit(unit: ContentUnit): boolean {
  return HEADING_KINDS.has(unit.kind);
}

/**
 * Whether Website-Bot renders the unit as a body-copy paragraph its checker
 * compares across routes. Every body kind does, and so does a subheading:
 * every section component prints `subheading` as a `<p>` (hero__subheading,
 * prose__subheading, editorial__lead, …), which the rendered checker's page
 * extractor collects with the paragraphs. Headings render as `<h*>` and
 * eyebrows are at most EYEBROW_LIMIT words, under DUPLICATE_MIN_WORDS, so
 * neither is compared there. (Live run c8-live-1: a subheading repeated on "/"
 * and /crm-transformation passed here and failed the rendered checker.)
 */
export function rendersAsParagraph(unit: ContentUnit): boolean {
  return !isHeadingUnit(unit) || unit.kind === "subheading";
}

/** Lowercased word tokens: letters and digits only, punctuation dropped. */
export function contentWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean);
}

function shingles(words: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (let index = 0; index + SHINGLE_WORDS <= words.length; index++) {
    set.add(words.slice(index, index + SHINGLE_WORDS).join(" "));
  }
  return set;
}

/**
 * Word 3-shingle Jaccard similarity of two texts, or null when either is
 * shorter than DUPLICATE_MIN_WORDS (such pairs are never compared). Tokens
 * are the rendered checker's, so "client's" is one word on both sides.
 */
export function shingleSimilarity(left: string, right: string): number | null {
  // The rendered checker's tokens (bot-interop renderedWords): an apostrophe
  // stays inside its word, so a pair scores the same here and there (AUD2-D3).
  const leftWords = renderedWords(left);
  const rightWords = renderedWords(right);
  if (leftWords.length < DUPLICATE_MIN_WORDS || rightWords.length < DUPLICATE_MIN_WORDS) {
    return null;
  }
  const a = shingles(leftWords);
  const b = shingles(rightWords);
  let shared = 0;
  for (const shingle of a) if (b.has(shingle)) shared += 1;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

function blockUnits(routeId: string, location: string, block: unknown): ContentUnit[] {
  const value = block as { kind?: unknown; text?: unknown; items?: unknown };
  if ((value.kind === "paragraph" || value.kind === "quote") && typeof value.text === "string") {
    return [{ route_id: routeId, location, kind: value.kind, text: value.text }];
  }
  if ((value.kind === "bullets" || value.kind === "steps") && Array.isArray(value.items)) {
    return value.items
      .filter((item): item is string => typeof item === "string")
      .map((item, index) => ({
        route_id: routeId,
        location: `${location}.items[${index}]`,
        kind: "item" as const,
        text: item,
      }));
  }
  return [];
}

/** Every heading and body unit of a route, in reading order. */
/** The role of each contract section of a route, by section id. */
function sectionRoles(contractRoute: PageContentContractRoute): Map<string, SectionRole> {
  return new Map(
    contractRoute.sections.map((section) => [
      section.section_id,
      isFaqContractSection(section)
        ? "faq"
        : isFunctionalContractSection(section)
          ? "functional"
          : "prose",
    ]),
  );
}

/**
 * Every heading and body unit of a route, in reading order. With the route's
 * contract, each unit also carries its section's role.
 */
export function contentUnits(
  route: StructuredContentRoute,
  contractRoute?: PageContentContractRoute,
): ContentUnit[] {
  const roles = contractRoute ? sectionRoles(contractRoute) : undefined;
  const units: ContentUnit[] = [];
  for (const section of route.sections) {
    const at = `sections.${section.section_id}`;
    const role = roles?.get(section.section_id);
    const withRole = (unit: ContentUnit): ContentUnit =>
      role ? { ...unit, section_role: role } : unit;
    for (const kind of ["eyebrow", "heading", "subheading"] as const) {
      const text = section[kind];
      if (typeof text === "string" && text.trim()) {
        units.push(withRole({ route_id: route.route_id, location: `${at}.${kind}`, kind, text }));
      }
    }
    section.blocks.forEach((block, index) => {
      units.push(...blockUnits(route.route_id, `${at}.blocks[${index}]`, block).map(withRole));
    });
  }
  route.faqs.forEach((faq, index) => {
    units.push({
      route_id: route.route_id,
      location: `faqs[${index}].answer`,
      kind: "faq_answer",
      text: faq.answer,
      section_role: "faq",
    });
  });
  return units;
}

/**
 * Whether a unit sits where a repeated line is legitimate on a small site: a
 * shared call-to-action or contact line in a functional section. An FAQ answer
 * is not: an answer repeated on two routes tells the second route's reader
 * nothing new (campaign 10, F-009).
 */
function repeatTolerant(unit: ContentUnit): boolean {
  return unit.section_role === "functional";
}

function snippet(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function duplicateFinding(unit: ContentUnit, other: ContentUnit, similarity: number): string {
  const where =
    other.route_id === unit.route_id
      ? other.location
      : `route "${other.route_id}" ${other.location}`;
  // A subheading compared across routes is a rendered paragraph repeating
  // another one, not body copy restating a heading.
  if (isHeadingUnit(other) && unit.kind !== "subheading") {
    return (
      `HEADING_RESTATED: ${unit.location} (${unit.kind}) restates the ${other.kind} at ${where} ` +
      `(${percent(similarity)} 3-word-shingle similarity, limit ${percent(DUPLICATE_SIMILARITY)}): ` +
      `"${snippet(unit.text)}". Never repeat a heading as body copy or as a quote; write new body copy.`
    );
  }
  return (
    `DUPLICATE_CONTENT: ${unit.location} (${unit.kind}) repeats ${where} ` +
    `(${percent(similarity)} 3-word-shingle similarity, limit ${percent(DUPLICATE_SIMILARITY)}): ` +
    `"${snippet(unit.text)}". Rewrite it with wording specific to this route and section.`
  );
}

/** Build-mechanics terms no verified fact uses as a word (URLs excluded). */
export function ungroundedMechanicsTerms(contractRoute: PageContentContractRoute): string[] {
  return ungroundedMechanicsTermsForFacts(contractRoute.business_facts);
}

/**
 * The same filter over a bare fact list: the blueprint stage has the request's
 * facts but no contract route yet (requirement-satisfiability.ts).
 */
export function ungroundedMechanicsTermsForFacts(facts: VerifiedBusinessFact[]): string[] {
  const factWords = new Set(contentWords(withoutUrls(buildFactCorpus(facts))));
  return BUILD_MECHANICS_TERMS.filter((term) => !factWords.has(term) && !factWords.has(`${term}s`));
}

/**
 * A word and the singular forms an English plural ending allows: "endpoints"
 * reads as "endpoint", "addresses" as "address". A rule over the tokenizer's
 * words, never a kept list of plurals; a candidate is only ever compared with
 * a build-mechanics term, so a non-word singular ("addresse") matches nothing.
 */
function singularForms(word: string): string[] {
  const forms = [word];
  if (word.length > 3 && word.endsWith("es")) forms.push(word.slice(0, -2));
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) forms.push(word.slice(0, -1));
  return forms;
}

/**
 * The build-mechanics terms a text says, as BUILD_MECHANICS_IN_COPY reads copy:
 * each term as a whole word, singular or plural ("our endpoints", "webhooks";
 * operator decision D20, LIVE-F-8), verified URLs removed. The
 * requirement-satisfiability check calls this same function, so the two cannot
 * disagree about what copy says a term.
 */
export function mechanicsTermsInText(
  text: string,
  terms: readonly string[],
  hosts: ReadonlySet<string>,
): string[] {
  const words = new Set(contentWords(stripVerifiedUrls(text, hosts)).flatMap(singularForms));
  return terms.filter((term) => words.has(term));
}

function mechanicsFindings(
  units: readonly ContentUnit[],
  contractRoute: PageContentContractRoute,
): string[] {
  const findings: string[] = [];
  const terms = ungroundedMechanicsTerms(contractRoute);
  const hosts = verifiedUrlHosts(contractRoute.business_facts);
  for (const unit of units) {
    for (const term of mechanicsTermsInText(unit.text, terms, hosts)) {
      findings.push(
        `BUILD_MECHANICS_IN_COPY: ${unit.location} says "${term}", which describes how the site ` +
          `is built, not the business: "${snippet(unit.text)}". Remove it and state availability plainly.`,
      );
    }
  }
  return findings;
}

/* ── Verified contact facts ──────────────────────────────────────────────────
 * A sentence that only restates the business's verified contact facts (name,
 * address, phone, email, hours, service area) is legitimately identical on
 * every route ("Call Acme Plumbing at 555-0100, Monday to Friday."). It is
 * left out of the duplicate comparison. A sentence with any word that is
 * neither a contact-fact word nor contact framing ("call", "visit", "open",
 * weekdays, …) is compared as before, at the same threshold and unit size.
 */

const CONTACT_FACT_KEY =
  /name|address|street|city|state|zip|postal|phone|telephone|tel|email|hours|opening|schedule|service_area|area|location|region|contact|url|website|site/;

/** Words that frame a contact detail without saying anything else. */
const CONTACT_FRAMING_WORDS: ReadonlySet<string> = new Set([
  ..."a an and or the to at in on of for by from with is are we our us you your".split(" "),
  ..."call phone text email reach contact visit book find write message us".split(" "),
  ..."open hours closed office located serve serving serves service area areas".split(" "),
  ..."monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun".split(
    " ",
  ),
  ..."am pm through daily weekdays weekends noon".split(" "),
]);

/** Every word of the route's verified contact facts. */
export function contactFactWords(contractRoute: PageContentContractRoute): Set<string> {
  const words = new Set<string>();
  for (const fact of contractRoute.business_facts) {
    if (!CONTACT_FACT_KEY.test(fact.key.toLowerCase())) continue;
    const values = Array.isArray(fact.value) ? fact.value : [fact.value];
    for (const value of values) for (const word of contentWords(String(value))) words.add(word);
  }
  return words;
}

/** Whether `sentence` says nothing but verified contact facts and framing. */
export function isContactFactSentence(sentence: string, factWords: ReadonlySet<string>): boolean {
  const words = contentWords(sentence);
  return (
    words.length > 0 &&
    words.some((word) => factWords.has(word)) &&
    words.every(
      (word) => factWords.has(word) || CONTACT_FRAMING_WORDS.has(word) || /^\d+$/.test(word),
    )
  );
}

/** A unit's text with its contact-fact-only sentences removed. */
function comparableText(text: string, factWords: ReadonlySet<string>): string {
  if (factWords.size === 0) return text;
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => !isContactFactSentence(sentence, factWords))
    .join(" ");
}

/* ── Spec-authored facts (shared rule D6a, bot-interop) ───────────────────────
 * Text that reproduces a fact the client's spec authored — a stage definition,
 * a named offer, a tagline — may appear on several routes: it is a fact, not
 * copy, and rewording it drifts from the spec. Its sentences are left out of
 * the CROSS-ROUTE comparison only, exactly as Website-Bot's checker leaves
 * them out (both read specFactIndex / withoutSpecFactSentences). The facts are
 * the ones the request carries; text the model wrote is compared as before.
 */

/** The spec-fact index of every verified business fact the request carries. */
export function requestSpecFacts(
  routes: readonly Pick<PageContentContractRoute, "business_facts">[],
): SpecFactIndex {
  return specFactIndex(routes.flatMap((route) => route.business_facts.map((fact) => fact.value)));
}

/** Whether the unit's whole text reproduces spec-authored facts and nothing else. */
export function isSpecFactUnit(unit: ContentUnit, facts: SpecFactIndex): boolean {
  return withoutSpecFactSentences(unit.text, facts).trim() === "";
}

/* ── Internal labels (shared rule D3a, bot-interop) ──────────────────────────
 * The rendered checker fails a section that prints its own component name as
 * a label: an eyebrow, or short copy of at most four words. An eyebrow is
 * optional, so one equal to the section's component class or section id is
 * dropped before validation (stripInternalLabelEyebrows); short body copy that
 * reads as the name is a finding the route's repair rewrites.
 */

/** Words up to which a body unit is short copy the rendered checker reads as a label. */
const LABEL_SHORT_COPY_MAX_WORDS = 4;

/** The ids a section's labels must never read as: its component class and section id. */
export function sectionLabelIds(
  contractRoute: PageContentContractRoute,
): Map<string, readonly string[]> {
  return new Map(
    contractRoute.sections.map((section) => [
      section.section_id,
      [section.component_class, section.section_id],
    ]),
  );
}

/**
 * Remove every eyebrow that reads as its section's component class or section
 * id ("RevOps Activation" on component `revops_activation`). Returns the
 * locations removed. An eyebrow comes from the producer only (D3) and is
 * optional, so dropping an internal label leaves a valid section.
 */
export function stripInternalLabelEyebrows(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
): string[] {
  const ids = sectionLabelIds(contractRoute);
  const removed: string[] = [];
  for (const section of route.sections) {
    const own = ids.get(section.section_id) ?? [section.section_id];
    if (typeof section.eyebrow === "string" && isInternalComponentLabel(section.eyebrow, own)) {
      removed.push(`sections.${section.section_id}.eyebrow`);
      delete section.eyebrow;
    }
  }
  return removed;
}

function internalLabelFindings(
  units: readonly ContentUnit[],
  contractRoute: PageContentContractRoute,
): string[] {
  const ids = sectionLabelIds(contractRoute);
  const findings: string[] = [];
  for (const unit of units) {
    const sectionId = /^sections\.([^.]+)\./.exec(unit.location)?.[1];
    if (sectionId === undefined) continue;
    const short =
      unit.kind === "eyebrow" || contentWords(unit.text).length <= LABEL_SHORT_COPY_MAX_WORDS;
    if (unit.kind === "heading" || unit.kind === "subheading" || !short) continue;
    const own = ids.get(sectionId) ?? [sectionId];
    if (!isInternalComponentLabel(unit.text, own)) continue;
    findings.push(
      `INTERNAL_LABEL: ${unit.location} (${unit.kind}) is the section's internal component name ` +
        `"${snippet(unit.text)}"; the rendered checker fails a section that prints its own name as a label. ` +
        (unit.kind === "eyebrow"
          ? "Omit the eyebrow or write one about the content."
          : "Write copy about the content instead."),
    );
  }
  return findings;
}

/* ── Information overlap (campaign 10, F-009) ────────────────────────────────
 * Different wording is not different information. Shingle similarity only sees
 * a reworded paragraph when most three-word runs survive; a paraphrase that
 * swaps glue words and reorders clauses keeps the SUBJECT words while losing
 * the runs. Information terms are those subject words: content words with
 * function words, contact framing and every verified-fact word removed, and
 * light suffix stemming so "inspects" and "inspection" agree. Brand facts are
 * therefore never what makes two units overlap, and shared facts pass.
 *
 * Two deterministic rules, both inside the existing gate (no judge):
 *   - unit: a prose unit whose information terms are at least
 *     INFORMATION_OVERLAP_UNIT covered by ONE earlier-route unit, and which
 *     carries at least INFORMATION_OVERLAP_UNIT_REVERSE of that unit's terms,
 *     restates it;
 *   - route: a route whose main prose and ONE earlier route's main prose each
 *     carry at least INFORMATION_OVERLAP_ROUTE of the other's terms restates
 *     that route.
 * A short linking summary (at most LINK_SUMMARY_MAX_WORDS words, and at most
 * LINK_SUMMARY_MAX_RATIO of what it summarizes) on a route that links to the
 * route it summarizes is the sanctioned way to touch an overlapping topic, and
 * passes: summarize and link, never repeat.
 */

/** Fewest information terms a unit carries before it is compared. */
export const INFORMATION_UNIT_MIN_TERMS = 8;
/** Share of a unit's terms one earlier unit may cover before it is a restatement. */
export const INFORMATION_OVERLAP_UNIT = 0.8;
/** Share of the earlier unit's terms the unit must also carry (it says that unit again). */
export const INFORMATION_OVERLAP_UNIT_REVERSE = 0.6;
/** Fewest information terms a route's main prose carries before it is compared. */
export const INFORMATION_ROUTE_MIN_TERMS = 15;
/**
 * Share of a route's main prose terms one earlier route may cover, AND share
 * of that earlier route's terms this route may repeat. Both directions: a home
 * page that touches every topic covers much of each service page's vocabulary,
 * and that alone is not a restatement; a route that says the earlier route
 * again carries most of ITS terms too.
 */
export const INFORMATION_OVERLAP_ROUTE = 0.6;
/** Longest unit that counts as a linking summary of another route. */
export const LINK_SUMMARY_MAX_WORDS = 35;

const FUNCTION_WORDS: ReadonlySet<string> = new Set(
  (
    "a an the and or but nor so yet of to in on at by for with from into onto over under about " +
    "after before between through during without within across against among around than then " +
    "as is are was were be been being am do does did done doing have has had having can could " +
    "may might must shall should will would it its it's this that these those there here what " +
    "which who whom whose when where why how all any each every both either neither some such " +
    "no not only own same other another more most less least very just also too even still " +
    "we our ours us you your yours they their theirs them he she his her i me my mine one ones " +
    "if because while until unless whether up down out off again further once get gets got " +
    "make makes made let lets help helps helped way ways thing things"
  ).split(" "),
);

/** Strip common English suffixes so inflections of one word agree. */
export function stemTerm(word: string): string {
  for (const [suffix, replacement] of [
    ["ations", ""],
    ["ation", ""],
    ["ings", ""],
    ["ing", ""],
    ["ies", "y"],
    ["ied", "y"],
    ["edly", ""],
    ["ed", ""],
    ["ly", ""],
    ["ers", ""],
    ["er", ""],
    ["es", ""],
    ["s", ""],
  ] as const) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 4) {
      return word.slice(0, -suffix.length) + replacement;
    }
  }
  return word;
}

/** Every word of the route's verified business facts, stemmed. */
export function factTermSet(contractRoute: PageContentContractRoute): Set<string> {
  const terms = new Set<string>();
  for (const fact of contractRoute.business_facts) {
    const values = Array.isArray(fact.value) ? fact.value : [fact.value];
    for (const value of values) {
      for (const word of contentWords(String(value))) terms.add(stemTerm(word));
    }
  }
  return terms;
}

/**
 * The subject terms of a short query: every word that is not a function word,
 * stemmed; numbers and short tokens kept ("tier 2", "p2"), since in a query
 * each one names the need.
 */
export function queryTerms(query: string): Set<string> {
  return new Set(
    contentWords(query)
      .filter((word) => !FUNCTION_WORDS.has(word))
      .map(stemTerm),
  );
}

/** The information terms of a text: subject words, stemmed, facts removed. */
export function informationTerms(text: string, factTerms: ReadonlySet<string>): Set<string> {
  const terms = new Set<string>();
  for (const word of contentWords(withoutUrls(text))) {
    if (word.length < 3 || /^\d+$/.test(word)) continue;
    if (FUNCTION_WORDS.has(word) || CONTACT_FRAMING_WORDS.has(word)) continue;
    const stem = stemTerm(word);
    if (factTerms.has(stem) || factTerms.has(word)) continue;
    terms.add(stem);
  }
  return terms;
}

/** Share of `subject`'s terms that `other` also carries. */
export function informationCoverage(
  subject: ReadonlySet<string>,
  other: ReadonlySet<string>,
): number {
  if (subject.size === 0) return 0;
  let shared = 0;
  for (const term of subject) if (other.has(term)) shared += 1;
  return shared / subject.size;
}

/**
 * Whether a unit is main prose: body copy outside functional and FAQ sections,
 * at least DUPLICATE_MIN_WORDS long (shorter units are never compared, as in
 * every other duplicate rule here).
 */
function isMainProse(unit: ContentUnit): boolean {
  return (
    unit.section_role !== "functional" &&
    unit.section_role !== "faq" &&
    unit.kind !== "faq_answer" &&
    rendersAsParagraph(unit) &&
    renderedWords(unit.text).length >= DUPLICATE_MIN_WORDS
  );
}

/** Longest a linking summary may be, as a share of the unit it summarizes. */
export const LINK_SUMMARY_MAX_RATIO = 0.6;

/**
 * Whether a unit is a short summary of another route's unit that this route
 * links to: at most LINK_SUMMARY_MAX_WORDS words AND at most
 * LINK_SUMMARY_MAX_RATIO of the summarized unit's length. A link never
 * licenses saying the other route's content again at full length.
 */
function isLinkedSummary(
  unit: ContentUnit,
  of: ContentUnit,
  route: StructuredContentRoute,
): boolean {
  const words = contentWords(unit.text).length;
  return (
    words <= LINK_SUMMARY_MAX_WORDS &&
    words <= LINK_SUMMARY_MAX_RATIO * contentWords(of.text).length &&
    route.internal_links.some((link) => link.target_route_id === of.route_id)
  );
}

function informationFindings(
  route: StructuredContentRoute,
  units: readonly ContentUnit[],
  contractRoute: PageContentContractRoute,
  accepted: readonly ContentUnit[],
  textOf: (unit: ContentUnit) => string,
  alreadyFound: ReadonlySet<string>,
): string[] {
  const factTerms = factTermSet(contractRoute);
  const termsOf = (unit: ContentUnit) => informationTerms(textOf(unit), factTerms);
  const earlier = accepted.filter((unit) => unit.route_id !== route.route_id && isMainProse(unit));
  const earlierTerms = earlier.map((unit) => ({ unit, terms: termsOf(unit) }));
  const findings: string[] = [];
  const summaries = new Set<string>();
  for (const unit of units.filter(isMainProse)) {
    if (alreadyFound.has(unit.location)) continue;
    const terms = termsOf(unit);
    if (terms.size < INFORMATION_UNIT_MIN_TERMS) continue;
    for (const other of earlierTerms) {
      const coverage = informationCoverage(terms, other.terms);
      if (coverage < INFORMATION_OVERLAP_UNIT) continue;
      const links = route.internal_links.some(
        (link) => link.target_route_id === other.unit.route_id,
      );
      if (informationCoverage(other.terms, terms) < INFORMATION_OVERLAP_UNIT_REVERSE) {
        // It says part of that unit: a summary of a topic another route owns.
        // A summary is fine; an unlinked one is not (summarize AND link).
        if (links) {
          summaries.add(unit.location);
        } else {
          findings.push(
            `DUPLICATE_CONTENT: ${unit.location} (${unit.kind}) summarizes route "${other.unit.route_id}" ` +
              `${other.unit.location} (${percent(coverage)} of its subject terms come from it) without ` +
              `linking to it: "${snippet(unit.text)}". A topic another route owns is summarized and ` +
              `linked: add an internal link to route "${other.unit.route_id}", or write what this route adds.`,
          );
        }
        break;
      }
      if (isLinkedSummary(unit, other.unit, route)) {
        summaries.add(unit.location);
        break;
      }
      findings.push(
        `DUPLICATE_CONTENT: ${unit.location} (${unit.kind}) restates route "${other.unit.route_id}" ` +
          `${other.unit.location} in different words (${percent(coverage)} of its subject terms, ` +
          `limit ${percent(INFORMATION_OVERLAP_UNIT)}): "${snippet(unit.text)}". Different wording is ` +
          `not different information: write what this route adds, or summarize that topic in at most ` +
          `${LINK_SUMMARY_MAX_WORDS} words and link to route "${other.unit.route_id}".`,
      );
      break;
    }
  }
  // Route level: this route's main prose against each earlier route's.
  const own = new Set<string>();
  for (const unit of units.filter(isMainProse)) {
    if (summaries.has(unit.location)) continue;
    for (const term of termsOf(unit)) own.add(term);
  }
  if (own.size >= INFORMATION_ROUTE_MIN_TERMS) {
    const byRoute = new Map<string, Set<string>>();
    for (const { unit, terms } of earlierTerms) {
      const set = byRoute.get(unit.route_id) ?? new Set<string>();
      for (const term of terms) set.add(term);
      byRoute.set(unit.route_id, set);
    }
    for (const [routeId, terms] of byRoute) {
      const coverage = Math.min(informationCoverage(own, terms), informationCoverage(terms, own));
      if (coverage < INFORMATION_OVERLAP_ROUTE) continue;
      findings.push(
        `DUPLICATE_CONTENT: route "${route.route_id}" main content restates route "${routeId}" ` +
          `(${percent(coverage)} of their subject terms shared both ways, limit ${percent(INFORMATION_OVERLAP_ROUTE)}). ` +
          `Each route serves its own primary information need: write what this route's subject adds, ` +
          `and summarize route "${routeId}"'s topic with a link instead of repeating it.`,
      );
      break;
    }
  }
  return findings;
}

/** Findings fail the route; warnings are reported and fail nothing. */
export interface ContentReport {
  findings: string[];
  warnings: string[];
}

/** Whether two texts are the same words in the same order (an exact repeat). */
function isExactRepeat(left: string, right: string): boolean {
  const words = renderedWords(left);
  return words.length >= DUPLICATE_MIN_WORDS && words.join(" ") === renderedWords(right).join(" ");
}

/**
 * Duplication and copy-hygiene report for one generated route. `accepted`
 * holds the units of routes accepted earlier in the same package (generation
 * is sequential per route).
 *
 * No-repeat scope (campaign 8, tightened in campaign 10 F-009): a
 * near-duplicate within the route, and an exact or near-duplicate repeat
 * ACROSS routes, are findings; a cross-route repeat is only a warning when
 * BOTH copies sit in a functional section (a shared CTA or contact line). An
 * FAQ answer repeated on another route fails. A prose unit or a whole route
 * that restates an earlier route in different words fails the information
 * overlap rules above, unless it is a short summary that links to that route.
 * Required FAQs are checked here too (structured-content-faq.ts). An accepted
 * unit without a section role is never tolerated. Sentences that only restate
 * verified contact facts are compared by neither.
 */
export function findContentReport(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  accepted: readonly ContentUnit[],
  specFacts: SpecFactIndex = requestSpecFacts([contractRoute]),
  renderedRules: RenderedContentRuleInputs = {},
): ContentReport {
  const units = contentUnits(route, contractRoute);
  const body = units.filter((unit) => !isHeadingUnit(unit));
  const headings = units.filter(isHeadingUnit);
  const findings: string[] = [];
  const warnings: string[] = [];
  const factWords = contactFactWords(contractRoute);
  const comparable = (candidate: ContentUnit) => comparableText(candidate.text, factWords);
  // Across routes, spec-authored fact sentences are not compared (D6a).
  const crossComparable = (candidate: ContentUnit) =>
    withoutSpecFactSentences(comparable(candidate), specFacts);
  const nearDuplicate = (
    text: string,
    others: readonly ContentUnit[],
    compare: (candidate: ContentUnit) => string = comparable,
  ) => {
    for (const other of others) {
      const similarity = shingleSimilarity(text, compare(other));
      if (similarity !== null && similarity >= DUPLICATE_SIMILARITY) return { other, similarity };
    }
    return undefined;
  };
  // Units already reported as repeats, so the information rule adds nothing twice.
  const duplicated = new Set<string>();
  // Rendered-paragraph units of earlier routes: what the checker compares.
  const acceptedParagraphs = accepted.filter(rendersAsParagraph);
  const crossRouteReport = (unit: ContentUnit): void => {
    const text = crossComparable(unit);
    // Across routes: an exact repeat fails — unless both copies sit in
    // functional or FAQ sections, where it is a warning; a near-duplicate is
    // a warning. Headings of earlier routes stay compared with body copy
    // (stricter than the checker, never looser).
    const pool = isHeadingUnit(unit) ? acceptedParagraphs : accepted;
    const exact = pool.find((other) => isExactRepeat(text, crossComparable(other)));
    if (exact) {
      const tolerated = repeatTolerant(unit) && repeatTolerant(exact);
      (tolerated ? warnings : findings).push(duplicateFinding(unit, exact, 1));
      if (!tolerated) duplicated.add(unit.location);
      return;
    }
    // A reworded repeat is still a repeat (campaign 10, F-009): it fails
    // unless both copies sit in functional sections.
    const crossRoute = nearDuplicate(text, pool, crossComparable);
    if (crossRoute) {
      const tolerated = repeatTolerant(unit) && repeatTolerant(crossRoute.other);
      (tolerated ? warnings : findings).push(
        duplicateFinding(unit, crossRoute.other, crossRoute.similarity),
      );
      if (!tolerated) duplicated.add(unit.location);
    }
  };

  body.forEach((unit, index) => {
    const text = comparable(unit);
    // Within the route: an earlier body unit, or any heading, restated.
    const inRoute = nearDuplicate(text, [...headings, ...body.slice(0, index)]);
    if (inRoute) {
      findings.push(duplicateFinding(unit, inRoute.other, inRoute.similarity));
      return;
    }
    crossRouteReport(unit);
  });
  // A subheading renders as a paragraph, so it takes part in the cross-route
  // rules too (within the route it is a heading body copy must not restate).
  for (const unit of headings) if (rendersAsParagraph(unit)) crossRouteReport(unit);
  // Two subheadings on one page are two rendered paragraphs: the rendered
  // checker compares them with each other, so they are compared here too.
  const subheadings = headings.filter((unit) => unit.kind === "subheading");
  subheadings.forEach((unit, index) => {
    const repeated = nearDuplicate(comparable(unit), subheadings.slice(0, index));
    if (repeated) findings.push(duplicateFinding(unit, repeated.other, repeated.similarity));
  });

  findings.push(
    ...informationFindings(route, units, contractRoute, accepted, crossComparable, duplicated),
  );
  findings.push(...faqCoverageFindings(route, contractRoute));
  findings.push(...internalLabelFindings(units, contractRoute));
  findings.push(...mechanicsFindings(units, contractRoute));
  // The rendered checker's content rules (bot-interop rendered-content-rules),
  // judged here so the route's one repair can act on them.
  const rendered = renderedContentReport(route, contractRoute, renderedRules);
  findings.push(...rendered.findings);
  warnings.push(...rendered.warnings);
  return { findings, warnings };
}

/**
 * Every duplication and copy-hygiene finding for one generated route, as
 * repair evidence (the failing part of findContentReport).
 */
export function findContentFindings(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  accepted: readonly ContentUnit[],
  specFacts?: SpecFactIndex,
  renderedRules?: RenderedContentRuleInputs,
): string[] {
  return findContentReport(route, contractRoute, accepted, specFacts, renderedRules).findings;
}
