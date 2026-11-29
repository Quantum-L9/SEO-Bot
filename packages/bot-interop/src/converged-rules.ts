/**
 * Converged content rules (Campaign 8, lane X-1; CTO answer to D1-D6).
 *
 * Principle: the rendered site is what is gated, so the producer is told each
 * rendered rule, measured the same way. A producer rule may be stricter than
 * the rendered one, never looser or differently measured.
 *
 * These are the rules both bots converge on. The pre-convergence values in
 * content-rules.ts (RENDERED_*, PRODUCER_*, NO_REPEAT_RULE.rendered and
 * .producer, WORD_COUNT_METHODS.producer) stay exported, unchanged, until the
 * gate lanes (SB-2 for SEO-Bot, WB-2 for Website-Bot) switch over. Nothing in
 * either bot reads this module yet, so it changes no behaviour.
 */

/** Version of the converged rule set. Bump on any change below. */
export const CONVERGED_RULES_VERSION = "1.0.0" as const;

/* ------------------------------------------------------------------ */
/* D1 — one word count, the rendered method                           */
/* ------------------------------------------------------------------ */

/**
 * Rendered-text normalization, exactly as Website-Bot's rendered checker
 * applies it (src/validation/site-quality/checks.ts normalizeText): NFKC,
 * lower-case, curly quotes folded, anything but letters, numbers, apostrophes
 * and whitespace replaced by a space, whitespace collapsed.
 */
export function normalizeRenderedText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\p{L}\p{N}'\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Rendered-text word tokens (normalized letter/number tokens). */
export function renderedWords(value: string): string[] {
  const normalized = normalizeRenderedText(value);
  return normalized ? normalized.split(" ") : [];
}

/** The one shared word count: the rendered method. Both bots adopt it in their gate lanes. */
export function countRenderedWords(value: string): number {
  return renderedWords(value).length;
}

/* ------------------------------------------------------------------ */
/* D2 / D3 — label limits that govern different text                  */
/* ------------------------------------------------------------------ */

/**
 * Primary-navigation label limit (rendered rule). Primary navigation labels
 * come from the spec's route titles. Not the authored anchor-text limit: the
 * two govern different text and must not be merged.
 */
export const PRIMARY_NAV_LABEL_MAX_WORDS = 5;

/**
 * Authored link anchor-text limit (producer rule): every internal link anchor
 * the producer writes. Kept as the stricter producer rule; not the primary
 * navigation limit.
 */
export const AUTHORED_ANCHOR_TEXT_MAX_WORDS = 5;

/** Button (non-link control outside navigation) label limit, both sides. */
export const BUTTON_LABEL_MAX_WORDS = 8;

/**
 * Eyebrow limit (producer-only). Its source is the rendered title-case run-on
 * rule: eyebrows render upper-case, so every token counts as capitalized, and
 * the rendered checker flags six or more letter tokens without sentence
 * punctuation as a run-on.
 */
export const EYEBROW_LIMIT = {
  max_words: 5,
  owner: "producer",
  source:
    "rendered title-case run-on rule (prose_run_on_min_words 6, capitalized ratio 0.85; eyebrows render upper-case)",
} as const;

/* ------------------------------------------------------------------ */
/* D4 — one placeholder and template-artifact list                    */
/* ------------------------------------------------------------------ */

/**
 * How a marker matches rendered or produced text. Never by substring.
 *   token: the marker's whitespace tokens appear as consecutive whole tokens
 *          (case-insensitive; surrounding sentence punctuation ignored). With
 *          `prefix`, the marker's last token may open a longer token
 *          ("{{name}}", "[insert company]").
 *   value: the whole rendered value (an element's trimmed text) equals the
 *          marker exactly.
 */
export type PlaceholderMatch = "token" | "value";

export interface PlaceholderMarker {
  marker: string;
  match: PlaceholderMatch;
  prefix?: true;
}

/** The union of both bots' markers, each typed by how it matches. */
export const PLACEHOLDER_MARKERS: readonly PlaceholderMarker[] = [
  { marker: "undefined", match: "value" },
  { marker: "null", match: "value" },
  { marker: "NaN", match: "value" },
  { marker: "[object Object]", match: "value" },
  { marker: "todo", match: "token" },
  { marker: "tbd", match: "token" },
  { marker: "fixme", match: "token" },
  { marker: "lorem ipsum", match: "token" },
  { marker: "placeholder", match: "token" },
  { marker: "your company name", match: "token" },
  { marker: "coming soon", match: "token" },
  { marker: "xxxx", match: "token" },
  { marker: "validated fixture content for", match: "token" },
  { marker: "{{", match: "token", prefix: true },
  { marker: "[insert", match: "token", prefix: true },
  { marker: "<insert", match: "token", prefix: true },
];

/** Sentence punctuation ignored at a token's edges when matching a token marker. */
const LEADING_PUNCTUATION = new Set(['"', "'", "(", "["]);
const TRAILING_PUNCTUATION = new Set(['"', "'", ")", ".", ",", ";", ":", "!", "?", "]"]);

/** Linear trim of edge punctuation (no regular expression, no backtracking). */
function stripEdgePunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && LEADING_PUNCTUATION.has(token.charAt(start))) start += 1;
  while (end > start && TRAILING_PUNCTUATION.has(token.charAt(end - 1))) end -= 1;
  return token.slice(start, end);
}

function markerTokens(text: string): string[] {
  return text
    .split(/\s+/)
    .map((token) => token.toLowerCase())
    .filter(Boolean);
}

function tokenMatches(token: string, wanted: string, prefix: boolean): boolean {
  if (prefix) return token.startsWith(wanted);
  return stripEdgePunctuation(token) === wanted;
}

/** Whether one marker matches the text, by token or by whole value. */
export function matchesPlaceholderMarker(text: string, marker: PlaceholderMarker): boolean {
  if (marker.match === "value") return text.trim() === marker.marker;
  const tokens = markerTokens(text);
  const wanted = markerTokens(marker.marker);
  for (let start = 0; start + wanted.length <= tokens.length; start += 1) {
    const hit = wanted.every((part, offset) => {
      const last = offset === wanted.length - 1;
      return tokenMatches(tokens[start + offset] ?? "", part, last && marker.prefix === true);
    });
    if (hit) return true;
  }
  return false;
}

/** Every marker the text matches, in list order. */
export function findPlaceholderMarkers(
  text: string,
  markers: readonly PlaceholderMarker[] = PLACEHOLDER_MARKERS,
): PlaceholderMarker[] {
  return markers.filter((marker) => matchesPlaceholderMarker(text, marker));
}

/* ------------------------------------------------------------------ */
/* D5 — the FAQ section definition                                    */
/* ------------------------------------------------------------------ */

/**
 * A section is an FAQ section if and only if its contract renderer
 * (PageContentSectionQualityRules.renderer) is this renderer. Slot-based
 * inference is not part of the definition.
 */
export const FAQ_SECTION_RENDERER = "faq" as const;

export function isFaqRenderer(renderer: string | null): boolean {
  return renderer === FAQ_SECTION_RENDERER;
}

/* ------------------------------------------------------------------ */
/* D6 — the no-repeat rule, rendered scope with severity              */
/* ------------------------------------------------------------------ */

/**
 * One rule with four parts. Supersedes NO_REPEAT_RULE.rendered and
 * NO_REPEAT_RULE.producer, which remain exported as the pre-convergence
 * values. Words are counted with countRenderedWords.
 */
export const CONVERGED_NO_REPEAT_RULE = {
  exact_across_pages: { min_words: 8, severity: "fail" },
  near_within_page: {
    min_words: 8,
    shingle_words: 3,
    jaccard_at_least: 0.6,
    severity: "fail",
  },
  near_across_pages: {
    min_words: 8,
    shingle_words: 3,
    jaccard_at_least: 0.6,
    severity: "warn",
  },
  exempt: ["verified_contact_fact_restatement", "template_owned_static_copy"],
} as const;

export type ConvergedNoRepeatRule = typeof CONVERGED_NO_REPEAT_RULE;

export function copyConvergedNoRepeatRule(): ConvergedNoRepeatRule {
  return {
    exact_across_pages: { ...CONVERGED_NO_REPEAT_RULE.exact_across_pages },
    near_within_page: { ...CONVERGED_NO_REPEAT_RULE.near_within_page },
    near_across_pages: { ...CONVERGED_NO_REPEAT_RULE.near_across_pages },
    exempt: CONVERGED_NO_REPEAT_RULE.exempt,
  };
}
