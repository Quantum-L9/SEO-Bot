import {
  type ConvergedNoRepeatRule,
  copyConvergedNoRepeatRule,
  isFaqRenderer,
} from "./converged-rules.js";
import type { ContentSlot } from "./website-intelligence.js";

/**
 * Shared content and presentation rules (Campaign 8, lane X-1, root cause RC2).
 *
 * Website-Bot's rendered-site checker and SEO-Bot's content validator each
 * enforced rules the other side was never told. This module is the single
 * place both bots read those rules from. It moves and exposes rules; it does
 * not change a threshold. Every value here is the value its owning bot
 * enforced when the rule was moved.
 *
 * Ownership is unchanged by the move (L9-OWNER-001): a rule names the bot whose
 * gate enforces it. Where the two bots measure or limit the same thing
 * differently today, both rules are carried under distinct names and neither is
 * picked; reconciling them is a separate, recorded decision.
 *
 *   RENDERED_*      enforced by Website-Bot's rendered-site checker
 *                   (src/validation/site-quality/checks.ts), the rendering authority.
 *   PRODUCER_*      enforced by SEO-Bot's content validator
 *                   (src/build-intelligence/claim-grounding.ts, content-duplication.ts).
 *   PAGE_CONTRACT_* applied by Website-Bot's page-content-contract compiler
 *                   (src/intelligence/compile-page-content-contract.ts).
 */

/** Version of this rule set. Bump on any change to a value or vocabulary below. */
export const CONTENT_RULES_VERSION = "1.1.0" as const;

/* ------------------------------------------------------------------ */
/* Content slots                                                      */
/* ------------------------------------------------------------------ */

/**
 * The ContentSlot vocabulary as a runtime list, in its canonical order. Both
 * bots previously spelled this list by hand (Website-Bot blueprint compiler,
 * SEO-Bot request schema and schema guards).
 */
export const CONTENT_SLOTS = [
  "primary_offer",
  "service_overview",
  "differentiation",
  "trust",
  "process",
  "project_proof",
  "local_relevance",
  "objection_handling",
  "faq",
  "conversion",
  "metadata",
] as const satisfies readonly ContentSlot[];

/** Compile-time proof that CONTENT_SLOTS lists every ContentSlot: this alias fails to compile otherwise. */
type AssertTrue<T extends true> = T;
type MissingContentSlot = Exclude<ContentSlot, (typeof CONTENT_SLOTS)[number]>;
export type ContentSlotsAreExhaustive = AssertTrue<
  [MissingContentSlot] extends [never] ? true : false
>;

/* ------------------------------------------------------------------ */
/* Route classes and main-text word floors (Website-Bot, rendered)    */
/* ------------------------------------------------------------------ */

export const ROUTE_CLASSES = ["home", "content", "utility"] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];

/** Minimum words of rendered main text (header, nav and footer excluded) per route class. */
export const RENDERED_MAIN_TEXT_WORD_FLOORS: Readonly<Record<RouteClass, number>> = {
  home: 300,
  content: 200,
  utility: 60,
};

/** Route path prefixes the rendered checker classifies as utility pages. */
export const RENDERED_UTILITY_ROUTE_PREFIXES: readonly string[] = [
  "/contact",
  "/thank-you",
  "/thanks",
  "/confirmation",
  "/privacy",
  "/terms",
  "/legal",
  "/accessibility",
  "/404",
  "/sitemap",
];

/**
 * Route class of a path, exactly as the rendered checker classifies it: "/" or
 * "" is home; a path equal to a utility prefix, or below one, is utility
 * (case-insensitive); anything else is content.
 */
export function routeClassForPath(
  path: string,
  utilityPrefixes: readonly string[] = RENDERED_UTILITY_ROUTE_PREFIXES,
): RouteClass {
  if (path === "/" || path === "") return "home";
  const normalized = path.toLowerCase();
  if (
    utilityPrefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))
  )
    return "utility";
  return "content";
}

/* ------------------------------------------------------------------ */
/* No-repeat rule (both bots, same values)                            */
/* ------------------------------------------------------------------ */

/**
 * Exact and near-duplicate prose. Both bots use the same values: units shorter
 * than `min_words` are never compared, and two units whose word 3-shingle
 * Jaccard similarity is at least `near_duplicate_similarity` are duplicates.
 *
 * They apply them to different scopes, so the scopes are carried per bot and
 * neither is picked:
 *   - rendered (Website-Bot `checks.ts`): near-duplicate within a page, exact
 *     repeat only across pages, over rendered paragraphs;
 *   - producer (SEO-Bot `content-duplication.ts`): near-duplicate within a
 *     route and across routes, over body units compared with earlier body
 *     units and with headings.
 * The two bots also tokenize words differently (see WORD_COUNT_METHODS).
 *
 * Pre-convergence values: superseded by CONVERGED_NO_REPEAT_RULE
 * (converged-rules.ts, decision D6) once the gate lanes switch over.
 */
export const NO_REPEAT_RULE = {
  min_words: 8,
  near_duplicate_similarity: 0.6,
  shingle_words: 3,
  rendered: {
    within_page: "near_duplicate",
    across_pages: "exact",
    compares: "rendered paragraphs",
  },
  producer: {
    within_route: "near_duplicate",
    across_routes: "near_duplicate",
    compares: "body units against earlier body units and headings",
  },
} as const;

export type NoRepeatRule = typeof NO_REPEAT_RULE;

function copyNoRepeatRule(): NoRepeatRule {
  return {
    ...NO_REPEAT_RULE,
    rendered: { ...NO_REPEAT_RULE.rendered },
    producer: { ...NO_REPEAT_RULE.producer },
  };
}

/* ------------------------------------------------------------------ */
/* Control, label and run-on limits                                   */
/* ------------------------------------------------------------------ */

/**
 * Rendered-control limits (Website-Bot). A navigation control may carry at
 * most `nav_label_max_words`; a non-link control outside navigation (a button)
 * at most `button_label_max_words`. Title-case run-on text is flagged in body
 * copy from `prose_run_on_min_words` letter tokens and in controls from
 * `control_run_on_min_words`, when at least `run_on_capitalized_ratio` of the
 * tokens are capitalized (or minor words) and no sentence punctuation appears.
 * Words are counted with the rendered method (WORD_COUNT_METHODS.rendered).
 */
export const RENDERED_CONTROL_LIMITS = {
  nav_label_max_words: 5,
  button_label_max_words: 8,
  prose_run_on_min_words: 6,
  control_run_on_min_words: 7,
  run_on_capitalized_ratio: 0.85,
} as const;

/** Words the title-case run-on rule counts as capitalized whatever their case. */
export const RENDERED_RUN_ON_MINOR_WORDS: readonly string[] = [
  "a",
  "an",
  "and",
  "of",
  "the",
  "to",
  "in",
  "for",
  "on",
  "or",
  "&",
  "us",
];

/**
 * Producer-side word limits for short fields (SEO-Bot). Derived by SEO-Bot from
 * the rendered limits above, but not identical to them: the anchor limit
 * applies to every internal link, not only navigation; the eyebrow limit has
 * no rendered counterpart; words are counted by whitespace
 * (WORD_COUNT_METHODS.producer).
 *
 * Pre-convergence values. Converged (decisions D2, D3):
 * AUTHORED_ANCHOR_TEXT_MAX_WORDS, EYEBROW_LIMIT and BUTTON_LABEL_MAX_WORDS,
 * counted with countRenderedWords (converged-rules.ts).
 */
export const PRODUCER_PRESENTATION_LIMITS = {
  anchor_text: 5,
  eyebrow: 5,
  cta_label: 8,
} as const;

/**
 * How each bot counts words for the limits above. They disagree on text with
 * punctuation-only tokens ("Get started — today" is 3 rendered words and 4
 * producer words).
 */
export const WORD_COUNT_METHODS = {
  /** NFKC, lower-case, curly quotes folded, non letter/number/apostrophe to space, split on whitespace. */
  rendered: "normalized_letter_number_tokens",
  /**
   * Split on whitespace.
   * @deprecated Decision D1: both bots converge on the rendered method
   * (countRenderedWords in converged-rules.ts).
   */
  producer: "whitespace_tokens",
} as const;

/* ------------------------------------------------------------------ */
/* Section substance floor (SEO-Bot)                                  */
/* ------------------------------------------------------------------ */

/** Words a produced section must carry before it counts as substantive (SEO-Bot). */
export const PRODUCER_SECTION_SUBSTANCE_MIN_WORDS = 10;

/* ------------------------------------------------------------------ */
/* Internal labels and template artifacts (Website-Bot, rendered)     */
/* ------------------------------------------------------------------ */

/**
 * Section/component labels the factory uses internally. Rendered as a heading,
 * label (eyebrow, kicker, badge) or short copy they fail the rendered checker.
 * Matched after rendered normalization.
 */
export const RENDERED_INTERNAL_LABELS: readonly string[] = [
  "trust signals",
  "trust signal",
  "service detail",
  "service details section",
  "services overview",
  "services grid",
  "trust bar",
  "cta banner",
  "prose section",
  "service area",
  "audience paths",
  "compliance note",
  "editorial section",
  "diagram section",
  "structured blocks",
  "section registry",
  "lead form",
  "contact form",
  "hero section",
  "faq section",
  "proof points",
  "social proof",
  "value proposition",
  "primary cta",
  "secondary cta",
];

/** Paragraphs of at most this many words are also matched against the internal labels. */
export const RENDERED_INTERNAL_LABEL_SHORT_COPY_MAX_WORDS = 4;

/**
 * Rendered text that can only come from a template printing raw data
 * (Website-Bot). `raw_value_tokens` are whitespace tokens and `marker_tokens`
 * letter-run tokens, both matched case-sensitively; the substrings match
 * anywhere; a `{{` followed later by `}}` is an unrendered placeholder.
 * Pre-convergence: superseded by PLACEHOLDER_MARKERS (converged-rules.ts, D4).
 */
export const RENDERED_TEMPLATE_ARTIFACTS = {
  raw_value_tokens: ["undefined", "null", "NaN"],
  marker_tokens: ["TODO", "TBD", "FIXME"],
  substrings_case_sensitive: ["[object Object]"],
  substrings_case_insensitive: ["lorem ipsum", "validated fixture content for"],
  placeholder_open: "{{",
  placeholder_close: "}}",
} as const;

/** Literals observed leaking between client sites (Website-Bot). Matched case-insensitively. */
export const RENDERED_CROSS_CLIENT_LITERALS: readonly string[] = [
  "safe haven",
  "safehaven",
  "safe haven roofing",
  "free roof inspection within 24 hours",
];

/* ------------------------------------------------------------------ */
/* Producer claim vocabularies (SEO-Bot)                              */
/* ------------------------------------------------------------------ */

/**
 * Content that was never actually written (SEO-Bot). Matched lower-case, as
 * substrings. Pre-convergence: superseded by PLACEHOLDER_MARKERS
 * (converged-rules.ts, decision D4), matched by token or whole value.
 */
export const PRODUCER_PLACEHOLDER_MARKERS: readonly string[] = [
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
 * Credential, warranty and availability claims (SEO-Bot). Each must be
 * corroborated by a verified fact containing the same token.
 */
export const PRODUCER_CREDENTIAL_CLAIM_TOKENS: readonly string[] = [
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

/** Phrases that assert scale without a number (SEO-Bot). The phrase itself must be in the facts. */
export const PRODUCER_MAGNITUDE_PHRASES: readonly string[] = [
  "decades of experience",
  "decades of",
  "generations of",
  "hundreds of",
  "thousands of",
  "countless",
  "years of experience",
];

/** Vocabulary describing how the site is built (SEO-Bot). Allowed only when a verified fact uses it. */
export const PRODUCER_BUILD_MECHANICS_TERMS: readonly string[] = [
  "endpoint",
  "webhook",
  "https",
  "invented",
  "placeholder",
];

/* ------------------------------------------------------------------ */
/* Page-contract coverage markers (Website-Bot compiler)              */
/* ------------------------------------------------------------------ */

/**
 * Lower-case substrings that make a coverage topic, entity or question a claim
 * only a verified fact can back (Website-Bot compiler). Deliberately a stemmed
 * superset of PRODUCER_CREDENTIAL_CLAIM_TOKENS: every credential token
 * contains one of these markers, so the contract never requires a phrase the
 * producer is forbidden to write ungrounded.
 */
export const PAGE_CONTRACT_UNVERIFIABLE_TOPIC_MARKERS: readonly string[] = [
  "licens",
  "certif",
  "accredit",
  "award",
  "bond",
  "years in business",
  "obligat",
  "financing",
  "free estimat",
  "free inspect",
  "money-back",
  "money back",
  "same-day",
  "same day",
  "24/7",
  "emergency servic",
  "guarantee",
  "warrant",
  "insured",
  "respond",
  "response time",
  "how quickly",
  "how fast",
  "how soon",
  "turnaround",
  "how long",
  "how much",
  "how many",
  "cost",
  "lifespan",
  "client outcom",
  "measurabl",
  "quantifiab",
  "quantified",
  "credibility signal",
  "third party",
  "third-party",
  "experience indicator",
  "track record",
  "case stud",
  "testimonial",
  "client logo",
  "portfolio",
  "client brand",
  "collaboration example",
  "industry-specific example",
  "client example",
  "client validation",
  "recognizable",
  "substantiat",
  "innovation",
  "latest",
  "industry",
  "benefit",
  "prominent",
];

/** Lower-case substrings that make a proof requirement one only a verified fact can satisfy. */
export const PAGE_CONTRACT_UNVERIFIABLE_PROOF_MARKERS: readonly string[] = [
  "community",
  "involvement",
  "participation",
  "award",
  "certif",
  "licens",
  "bond",
  "membership",
  "accredit",
  "statistic",
  "percentage",
  "lifespan",
  "savings",
  "cost",
  "rating",
  "data",
  "threshold",
  "years of experience",
  "success",
  "outcom",
  "evidence",
  "metric",
  "enterprise",
  "recogniz",
  "tracking",
  "client",
];

/** Proof requirements satisfiable by imagery rather than a textual fact; never dropped. */
export const PAGE_CONTRACT_IMAGE_BACKED_PROOF_MARKERS: readonly string[] = [
  "photo",
  "photos",
  "image",
  "images",
  "gallery",
  "diagram",
  "visual",
  "before and after",
  "before-and-after",
];

/* ------------------------------------------------------------------ */
/* Functional sections                                                */
/* ------------------------------------------------------------------ */

/**
 * Website-Bot section renderers whose job is an interaction rather than prose:
 * the lead form (contact_form → LeadForm), the call-to-action band (cta and
 * final_cta → CtaBanner) and the service-area map (service_area → ServiceArea),
 * as astro_template's SectionRenderer maps them. A section the template renders
 * with one of these is functional, so a prose floor can exempt it by component
 * class. Exposed as data only; no gate reads it yet.
 */
export const FUNCTIONAL_SECTION_RENDERERS = [
  "contact_form",
  "cta",
  "final_cta",
  "service_area",
] as const;
export type FunctionalSectionRenderer = (typeof FUNCTIONAL_SECTION_RENDERERS)[number];

export function isFunctionalSectionRenderer(renderer: string | null): boolean {
  return (
    renderer !== null && (FUNCTIONAL_SECTION_RENDERERS as readonly string[]).includes(renderer)
  );
}
/**
 * Where a section's authored eyebrow is presented by the section renderer.
 * A heading is an H2/H1 the checker judges as structure; a label is a
 * non-heading element (the checker's eyebrow/label rule); hidden means the
 * renderer does not print the authored field at all.
 */
export type EyebrowFieldPresentation = "label" | "heading" | "hidden";
/**
 * How one section renderer presents `eyebrow` with and without an authored
 * heading. The two cases differ because several components use the eyebrow as
 * the heading fallback only when no heading was authored.
 */
export interface EyebrowPresentation {
  with_heading: EyebrowFieldPresentation;
  without_heading: EyebrowFieldPresentation;
}
/**
 * A contract compiled before eyebrow presentation was recorded: nothing is
 * known, so the producer does not treat the eyebrow as body prose. The
 * rendered checker still judges whatever the template actually prints.
 */
export const UNKNOWN_EYEBROW_PRESENTATION: EyebrowPresentation = {
  with_heading: "hidden",
  without_heading: "hidden",
};
/** Comparable form of a conversion action name ("Request a Quote" ≡ "request_quote"). */
export function conversionActionKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

/**
 * The route a CTA action points at, without a fragment or trailing slash.
 * A route-form action ("/contact#quote") resolves against the same route as
 * "/contact"; a named action, tel: or https: URL has no route and returns
 * undefined. Producer and renderer resolve route-form CTAs with this one
 * function.
 */
export function routeActionPath(action: string): string | undefined {
  const trimmed = action.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const path = trimmed.split("#", 1)[0]?.split("?", 1)[0] ?? "";
  if (!path || path.includes("\\") || path.includes("\0")) return undefined;
  // Strip trailing slashes without a regex: CodeQL flags the equivalent
  // `/\/+$/` as a potential polynomial scan on attacker-shaped input.
  let end = path.length;
  while (end > 1 && path.charCodeAt(end - 1) === 47) end -= 1;
  return path.slice(0, end);
}
/* ------------------------------------------------------------------ */
/* Page-content-contract rule fields                                  */
/* ------------------------------------------------------------------ */
/** Rules that apply to one contract section. */
export interface PageContentSectionQualityRules {
  section_id: string;
  /**
   * The Website-Bot renderer the section's component class resolves to (a
   * registered component name, `layout:<variant>`, or `prose` for the generic
   * renderer); null when the class is unsupported or ambiguous.
   */
  renderer: string | null;
  /** True when `renderer` is one of FUNCTIONAL_SECTION_RENDERERS. */
  functional: boolean;
  /**
   * True if and only if `renderer` is the FAQ renderer: the FAQ-section
   * definition both bots converge on (decision D5).
   */
  faq: boolean;
  /** SEO-Bot's per-section substance floor, in producer words. */
  producer_substance_min_words: number;
  /**
   * How this renderer presents the section's authored eyebrow. Optional so a
   * contract compiled before this field existed still parses; consumers treat
   * an absent value as `UNKNOWN_EYEBROW_PRESENTATION`.
   */
  eyebrow_presentation?: EyebrowPresentation;
}

/** Rules that apply to one contract route and its sections. */
export interface PageContentRouteQualityRules {
  route_id: string;
  path: string;
  route_class: RouteClass;
  /** Rendered main-text floor for `route_class`, in rendered words. */
  main_text_word_floor: number;
  /** Pre-convergence no-repeat values and per-bot scopes. */
  no_repeat: NoRepeatRule;
  /** The no-repeat rule both bots converge on (decision D6). */
  converged_no_repeat: ConvergedNoRepeatRule;
  presentation_limits: {
    rendered: typeof RENDERED_CONTROL_LIMITS;
    producer: typeof PRODUCER_PRESENTATION_LIMITS;
    word_count_methods: typeof WORD_COUNT_METHODS;
  };
  /** Labels that must never render as a heading, label or short copy on this route. */
  internal_labels: string[];
  sections: PageContentSectionQualityRules[];
}

/**
 * The rule set a page-content contract carries. Kept beside the routes rather
 * than inside them, keyed by route and section id, so the route objects a
 * producer serializes are unchanged by carrying the rules.
 */
export interface PageContentQualityRules {
  rules_version: typeof CONTENT_RULES_VERSION;
  /**
   * The labels the assembled site's primary navigation will render, in order.
   * Compiled from the same resolver SiteAssemblerStage uses; empty when the
   * build has no primary navigation. Optional for older contracts.
   */
  primary_navigation_labels?: string[];
  /**
   * The operator-approved primary CTA label and the normalized action keys
   * that resolve to it. A producer CTA whose action matches one of these keys
   * is replaced at assembly and must not be judged as final presentation.
   */
  primary_cta?: {
    label: string;
    action_keys: string[];
    /**
     * The normalized route the operator's primary action resolves to
     * ("/contact"), when the site has one. A route-form producer CTA whose
     * path is this route is replaced at assembly even when its action carries
     * a fragment ("/contact#quote"); the producer projection omits that
     * authored label under the same rule.
     */
    destination_route?: string;
  };
  routes: PageContentRouteQualityRules[];
}

/** Rules for one route, given its already-built section rules. */
export function routeQualityRules(input: {
  route_id: string;
  path: string;
  sections: PageContentSectionQualityRules[];
}): PageContentRouteQualityRules {
  const routeClass = routeClassForPath(input.path);
  return {
    route_id: input.route_id,
    path: input.path,
    route_class: routeClass,
    main_text_word_floor: RENDERED_MAIN_TEXT_WORD_FLOORS[routeClass],
    no_repeat: copyNoRepeatRule(),
    converged_no_repeat: copyConvergedNoRepeatRule(),
    presentation_limits: {
      rendered: { ...RENDERED_CONTROL_LIMITS },
      producer: { ...PRODUCER_PRESENTATION_LIMITS },
      word_count_methods: { ...WORD_COUNT_METHODS },
    },
    internal_labels: [...RENDERED_INTERNAL_LABELS],
    sections: input.sections,
  };
}

/** Rules for one section whose renderer is already resolved. */
export function sectionQualityRules(input: {
  section_id: string;
  renderer: string | null;
  eyebrow_presentation?: EyebrowPresentation;
}): PageContentSectionQualityRules {
  return {
    section_id: input.section_id,
    renderer: input.renderer,
    functional: isFunctionalSectionRenderer(input.renderer),
    faq: isFaqRenderer(input.renderer),
    producer_substance_min_words: PRODUCER_SECTION_SUBSTANCE_MIN_WORDS,
    eyebrow_presentation: input.eyebrow_presentation ?? UNKNOWN_EYEBROW_PRESENTATION,
  };
}
