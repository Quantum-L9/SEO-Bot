import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTHORED_ANCHOR_TEXT_MAX_WORDS,
  CONVERGED_NO_REPEAT_RULE,
  countRenderedWords,
  EYEBROW_LIMIT,
  FAQ_SECTION_RENDERER,
  findPlaceholderMarkers,
  isFaqRenderer,
  NO_REPEAT_RULE,
  PLACEHOLDER_MARKERS,
  PRIMARY_NAV_LABEL_MAX_WORDS,
  PRODUCER_PLACEHOLDER_MARKERS,
  PRODUCER_PRESENTATION_LIMITS,
  RENDERED_CONTROL_LIMITS,
  RENDERED_TEMPLATE_ARTIFACTS,
  routeQualityRules,
  sectionQualityRules,
} from "../src/index.js";

test("D1: one word count, the rendered method", () => {
  assert.equal(countRenderedWords("Get started — today"), 3);
  assert.equal(countRenderedWords("  Don’t   wait!  "), 2);
  assert.equal(countRenderedWords(""), 0);
});

test("D2/D3: label limits keep their values under distinct names", () => {
  assert.equal(PRIMARY_NAV_LABEL_MAX_WORDS, RENDERED_CONTROL_LIMITS.nav_label_max_words);
  assert.equal(AUTHORED_ANCHOR_TEXT_MAX_WORDS, PRODUCER_PRESENTATION_LIMITS.anchor_text);
  assert.equal(EYEBROW_LIMIT.max_words, PRODUCER_PRESENTATION_LIMITS.eyebrow);
  assert.match(EYEBROW_LIMIT.source, /run-on/);
});

test("D4: the marker list is the union of both bots' markers", () => {
  const converged = new Set(PLACEHOLDER_MARKERS.map((entry) => entry.marker.toLowerCase()));
  for (const marker of PRODUCER_PLACEHOLDER_MARKERS) assert.ok(converged.has(marker), marker);
  for (const marker of [
    ...RENDERED_TEMPLATE_ARTIFACTS.raw_value_tokens,
    ...RENDERED_TEMPLATE_ARTIFACTS.marker_tokens,
    ...RENDERED_TEMPLATE_ARTIFACTS.substrings_case_sensitive,
    ...RENDERED_TEMPLATE_ARTIFACTS.substrings_case_insensitive,
    RENDERED_TEMPLATE_ARTIFACTS.placeholder_open,
  ])
    assert.ok(converged.has(marker.toLowerCase()), marker);
  for (const entry of PLACEHOLDER_MARKERS) assert.ok(["token", "value"].includes(entry.match));
});

test("D4: markers match by token or whole value, never by substring", () => {
  const names = (text: string) => findPlaceholderMarkers(text).map((entry) => entry.marker);
  assert.deepEqual(names("We will cover this today."), []);
  assert.deepEqual(names("Pricing: TBD."), ["tbd"]);
  assert.deepEqual(names("Hello {{name}}"), ["{{"]);
  assert.deepEqual(names("Call [insert phone]"), ["[insert"]);
  assert.deepEqual(names("lorem ipsum dolor"), ["lorem ipsum"]);
  assert.deepEqual(names("undefined"), ["undefined"]);
  assert.deepEqual(names("an undefined scope"), []);
  assert.deepEqual(names("null hypothesis"), []);
  assert.deepEqual(names("Our placeholders are gone"), []);
  assert.deepEqual(names('("TODO")'), ["todo"]);
  // Linear in input size: a long run of edge punctuation does not backtrack.
  assert.deepEqual(names(`${"!".repeat(50_000)}x`), []);
});

test("D5: an FAQ section is exactly one rendered by the faq renderer", () => {
  assert.equal(isFaqRenderer(FAQ_SECTION_RENDERER), true);
  for (const renderer of [null, "prose", "faq_list", "layout:editorial"])
    assert.equal(isFaqRenderer(renderer), false, String(renderer));
  assert.equal(sectionQualityRules({ section_id: "faq", renderer: "faq" }).faq, true);
  assert.equal(sectionQualityRules({ section_id: "q", renderer: "prose" }).faq, false);
});

test("D6: one no-repeat rule with four parts, values from the pre-convergence rule", () => {
  assert.equal(CONVERGED_NO_REPEAT_RULE.exact_across_pages.severity, "fail");
  assert.equal(CONVERGED_NO_REPEAT_RULE.near_within_page.severity, "fail");
  assert.equal(CONVERGED_NO_REPEAT_RULE.near_across_pages.severity, "warn");
  assert.deepEqual(
    [...CONVERGED_NO_REPEAT_RULE.exempt],
    ["verified_contact_fact_restatement", "template_owned_static_copy"],
  );
  for (const part of [
    CONVERGED_NO_REPEAT_RULE.exact_across_pages,
    CONVERGED_NO_REPEAT_RULE.near_within_page,
  ])
    assert.equal(part.min_words, NO_REPEAT_RULE.min_words);
  assert.equal(
    CONVERGED_NO_REPEAT_RULE.near_within_page.jaccard_at_least,
    NO_REPEAT_RULE.near_duplicate_similarity,
  );
  const route = routeQualityRules({ route_id: "home", path: "/", sections: [] });
  assert.deepEqual(route.converged_no_repeat, CONVERGED_NO_REPEAT_RULE);
  assert.notEqual(
    route.converged_no_repeat.near_within_page,
    CONVERGED_NO_REPEAT_RULE.near_within_page,
  );
});
