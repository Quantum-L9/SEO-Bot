import assert from "node:assert/strict";
import test from "node:test";
import {
  BOT_INTEROP_CONTRACT_DIGEST,
  CONTENT_RULES_VERSION,
  CONTENT_SLOTS,
  FUNCTIONAL_SECTION_RENDERERS,
  isFunctionalSectionRenderer,
  NO_REPEAT_RULE,
  PAGE_CONTRACT_UNVERIFIABLE_PROOF_MARKERS,
  PAGE_CONTRACT_UNVERIFIABLE_TOPIC_MARKERS,
  PRODUCER_CREDENTIAL_CLAIM_TOKENS,
  PRODUCER_MAGNITUDE_PHRASES,
  PRODUCER_PRESENTATION_LIMITS,
  PRODUCER_SECTION_SUBSTANCE_MIN_WORDS,
  RENDERED_CONTROL_LIMITS,
  RENDERED_INTERNAL_LABELS,
  RENDERED_MAIN_TEXT_WORD_FLOORS,
  routeClassForPath,
  routeQualityRules,
  sectionQualityRules,
  UNKNOWN_EYEBROW_PRESENTATION,
} from "../src/index.js";

test("contract identity is a sha256 hex digest", () => {
  assert.match(BOT_INTEROP_CONTRACT_DIGEST, /^[0-9a-f]{64}$/);
});

test("rule set is versioned", () => {
  assert.match(CONTENT_RULES_VERSION, /^\d+\.\d+\.\d+$/);
});

test("content slots are the eleven canonical slots, each once", () => {
  assert.equal(CONTENT_SLOTS.length, 11);
  assert.equal(new Set(CONTENT_SLOTS).size, CONTENT_SLOTS.length);
});

test("route class follows the rendered checker's path classification", () => {
  const cases: Array<[string, string]> = [
    ["/", "home"],
    ["", "home"],
    ["/contact", "utility"],
    ["/Contact", "utility"],
    ["/contact/thanks", "utility"],
    ["/privacy", "utility"],
    ["/contactus", "content"],
    ["/crm-transformation", "content"],
    ["/services/roofing", "content"],
  ];
  for (const [path, expected] of cases) assert.equal(routeClassForPath(path), expected, path);
});

test("word floors are the rendered checker's values", () => {
  assert.deepEqual({ ...RENDERED_MAIN_TEXT_WORD_FLOORS }, { home: 300, content: 200, utility: 60 });
});

test("every producer credential token is covered by a page-contract topic marker", () => {
  // The compiler drops coverage requirements that contain a marker; the
  // producer refuses ungrounded credential tokens. A token no marker covers
  // could be required by the contract and forbidden by the producer at once.
  const uncovered = PRODUCER_CREDENTIAL_CLAIM_TOKENS.filter(
    (token) => !PAGE_CONTRACT_UNVERIFIABLE_TOPIC_MARKERS.some((marker) => token.includes(marker)),
  );
  assert.deepEqual(uncovered, []);
});

test("the years-of-experience magnitude phrase is an unverifiable proof marker", () => {
  assert.ok(PRODUCER_MAGNITUDE_PHRASES.includes("years of experience"));
  assert.ok(PAGE_CONTRACT_UNVERIFIABLE_PROOF_MARKERS.includes("years of experience"));
});

test("no-repeat scopes are carried per bot: exact-only across rendered pages, near across routes", () => {
  assert.equal(NO_REPEAT_RULE.rendered.within_page, "near_duplicate");
  assert.equal(NO_REPEAT_RULE.rendered.across_pages, "exact");
  assert.equal(NO_REPEAT_RULE.producer.across_routes, "near_duplicate");
});

test("route rules carry the class floor, no-repeat rule, both limit sets and the labels", () => {
  const home = routeQualityRules({ route_id: "home", path: "/", sections: [] });
  assert.equal(home.route_class, "home");
  assert.equal(home.main_text_word_floor, 300);
  assert.deepEqual(home.no_repeat, NO_REPEAT_RULE);
  assert.notEqual(home.no_repeat.rendered, NO_REPEAT_RULE.rendered);
  assert.deepEqual(home.presentation_limits.rendered, { ...RENDERED_CONTROL_LIMITS });
  assert.deepEqual(home.presentation_limits.producer, { ...PRODUCER_PRESENTATION_LIMITS });
  assert.deepEqual(home.internal_labels, [...RENDERED_INTERNAL_LABELS]);
  assert.notEqual(home.internal_labels, RENDERED_INTERNAL_LABELS);
  const contact = routeQualityRules({ route_id: "contact", path: "/contact", sections: [] });
  assert.equal(contact.route_class, "utility");
  assert.equal(contact.main_text_word_floor, 60);
});

test("only the form, CTA band and map renderers are functional", () => {
  for (const renderer of FUNCTIONAL_SECTION_RENDERERS)
    assert.equal(isFunctionalSectionRenderer(renderer), true, renderer);
  for (const renderer of [null, "hero", "faq", "prose", "process", "layout:editorial"])
    assert.equal(isFunctionalSectionRenderer(renderer), false, String(renderer));
  const section = sectionQualityRules({ section_id: "final_cta", renderer: "cta" });
  assert.deepEqual(section, {
    section_id: "final_cta",
    renderer: "cta",
    functional: true,
    faq: false,
    producer_substance_min_words: PRODUCER_SECTION_SUBSTANCE_MIN_WORDS,
    eyebrow_presentation: UNKNOWN_EYEBROW_PRESENTATION,
  });
});
