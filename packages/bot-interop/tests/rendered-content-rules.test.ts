import assert from "node:assert/strict";
import test from "node:test";
import {
  controlLabelsForMatching,
  controlsAsBodyCopyMatches,
  crossClientLiteralsIn,
  isBusinessNameHeading,
  isTitleCaseRunOn,
  RENDERED_CONTENT_RULE_COUNTERPARTS,
  RENDERED_CONTROL_LIMITS,
  RENDERED_CROSS_CLIENT_LITERALS,
  renderedShingleJaccard,
  wordFloorVerdict,
} from "../src/index.js";

test("run-on-text: a glued title-case label sequence is a run-on; prose is not", () => {
  assert.equal(isTitleCaseRunOn("Home Services About Us Contact Get A Free Quote"), true);
  assert.equal(isTitleCaseRunOn("We map every account to the deals it can close."), false);
  // Sentence punctuation means prose, however capitalized.
  assert.equal(isTitleCaseRunOn("Home, Services, About Us, Contact, Get A Quote"), false);
  // Body copy is judged from six letter tokens, a control from seven.
  const six = "Audit Map Enrich Prioritize Act Measure";
  assert.equal(isTitleCaseRunOn(six), true);
  assert.equal(isTitleCaseRunOn(six, RENDERED_CONTROL_LIMITS.control_run_on_min_words), false);
  assert.equal(
    isTitleCaseRunOn(`${six} Close`, RENDERED_CONTROL_LIMITS.control_run_on_min_words),
    true,
  );
});

test("controls-as-body-copy: a paragraph made of the page's control labels", () => {
  const labels = controlLabelsForMatching([
    "Home",
    "CRM Transformation",
    "AI RevOps",
    "How It Works",
    "Contact",
    "Book a strategy call and we will map your CRM", // longer than six words: not matched
  ]);
  assert.ok(!labels.includes("book a strategy call and we will map your crm"));
  assert.equal(
    controlsAsBodyCopyMatches("CRM Transformation AI RevOps How It Works Contact", labels),
    4,
  );
  assert.equal(
    controlsAsBodyCopyMatches(
      "CRM Transformation turns the rows you already own into accounts your team can act on.",
      labels,
    ),
    0,
  );
  // Fewer than two labels to match against: nothing is judged.
  assert.equal(controlsAsBodyCopyMatches("Contact Contact Contact Contact", ["contact"]), 0);
});

test("heading-equals-business-name: an H1/H2 outside the hero that is only the name", () => {
  const name = "Quantum AI Partners";
  assert.equal(
    isBusinessNameHeading({ level: 2, text: "Quantum AI Partners", inHero: false }, name),
    true,
  );
  assert.equal(
    isBusinessNameHeading({ level: 2, text: "quantum ai partners!", inHero: false }, name),
    true,
  );
  assert.equal(
    isBusinessNameHeading({ level: 1, text: "Quantum AI Partners", inHero: true }, name),
    false,
  );
  assert.equal(
    isBusinessNameHeading({ level: 3, text: "Quantum AI Partners", inHero: false }, name),
    false,
  );
  assert.equal(
    isBusinessNameHeading({ level: 2, text: "Why Quantum AI Partners", inHero: false }, name),
    false,
  );
  assert.equal(isBusinessNameHeading({ level: 2, text: "", inHero: false }, ""), false);
});

test("word-count-floor: fail below 80% of the floor, warn up to it", () => {
  assert.equal(wordFloorVerdict(300, 300), undefined);
  assert.equal(wordFloorVerdict(240, 300), "warn");
  assert.equal(wordFloorVerdict(239, 300), "fail");
});

test("cross-client-literal: whole-word match, the client's own name excluded", () => {
  const [literal] = RENDERED_CROSS_CLIENT_LITERALS;
  assert.ok(literal, "the shared list carries at least one literal");
  assert.deepEqual(crossClientLiteralsIn(`Welcome to ${literal} today`, [literal], "Acme"), [
    literal,
  ]);
  assert.deepEqual(
    crossClientLiteralsIn(`Welcome to ${literal}`, [literal], `${literal} Group`),
    [],
  );
  assert.deepEqual(crossClientLiteralsIn("nothing here", [literal], "Acme"), []);
});

test("shingles keep an apostrophe inside its word in both bots", () => {
  // "client's" is one token: splitting it would add the shingles "client s ..."
  // on one side only and move the score across the 0.6 line.
  const a = "Every client's pipeline is mapped to the accounts it can close this quarter";
  assert.equal(renderedShingleJaccard(a, a, 3), 1);
  assert.equal(
    renderedShingleJaccard(
      "the client's own data stays put",
      "the client s own data stays put",
      3,
    ) < 1,
    true,
  );
});

test("every counterpart names what answers it", () => {
  for (const [rule, counterpart] of Object.entries(RENDERED_CONTENT_RULE_COUNTERPARTS)) {
    if (counterpart.kind === "not_reachable") assert.ok(counterpart.reason.length > 20, rule);
    else assert.ok(counterpart.producer.startsWith("SEO-Bot "), rule);
  }
});
