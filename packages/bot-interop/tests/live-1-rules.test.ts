import assert from "node:assert/strict";
import test from "node:test";
import {
  CONVERGED_NO_REPEAT_RULE,
  internalComponentLabel,
  isInternalComponentLabel,
  isSpecFactVerbatim,
  SPEC_FACT_VERBATIM_EXEMPTION,
  specFactIndex,
  withoutSpecFactSentences,
} from "../src/index.js";

// The four stage definitions of the QAP spec, as the contract carries them
// (live run c8-live-1 rejected them as a cross-route repeat).
const STAGES = [
  "Connect: bring existing CRM and relevant enterprise records into a coherent analysis.",
  "Enrich & Transform: enrich records, infer evidence-supported relationships and visualize the connections through a dimensional relationship model.",
  "Activate RevOps: prioritize opportunities, present explainable next actions and preserve human approval before consequential outreach or execution.",
  "Close Deals: support opportunity progression, follow-through and measurement of actual outcomes; never guarantee a win.",
];
const MODEL_SENTENCE =
  "Quantum AI Partners turns dormant CRM records into enriched, explorable revenue intelligence.";

test("D6a: every spec stage definition is a verbatim fact; a model sentence is not", () => {
  const index = specFactIndex([...STAGES, 42, true, ["CRM Transformation", "AI RevOps"]]);
  for (const stage of STAGES) {
    assert.equal(isSpecFactVerbatim(stage, index), true, stage);
    // Rendered forms differ only in case and punctuation.
    assert.equal(isSpecFactVerbatim(stage.toUpperCase().replace(":", " —"), index), true);
    assert.equal(withoutSpecFactSentences(stage, index), "");
  }
  assert.equal(isSpecFactVerbatim("CRM Transformation", index), true);
  assert.equal(isSpecFactVerbatim(MODEL_SENTENCE, index), false);
  assert.equal(withoutSpecFactSentences(MODEL_SENTENCE, index), MODEL_SENTENCE);
  // A reworded stage is model-written text, not the fact.
  assert.equal(
    isSpecFactVerbatim("Connect: bring your CRM records into one coherent analysis.", index),
    false,
  );
});

test("D6a: only the fact sentences of a mixed paragraph are exempt", () => {
  const index = specFactIndex(STAGES);
  assert.equal(withoutSpecFactSentences(`${STAGES[0]} ${MODEL_SENTENCE}`, index), MODEL_SENTENCE);
  // A fact value of several sentences exempts each sentence on its own.
  const multi = specFactIndex(["First fact sentence here. Second fact sentence here."]);
  assert.equal(isSpecFactVerbatim("Second fact sentence here.", multi), true);
  // No facts: the text is compared unchanged.
  assert.equal(withoutSpecFactSentences(STAGES[0] ?? "", specFactIndex([])), STAGES[0]);
});

test("D6a: the exemption is a named rule outside the compiled no-repeat payload", () => {
  assert.equal(SPEC_FACT_VERBATIM_EXEMPTION, "spec_fact_verbatim_restatement");
  assert.equal(
    (CONVERGED_NO_REPEAT_RULE.exempt as readonly string[]).includes(SPEC_FACT_VERBATIM_EXEMPTION),
    false,
  );
});

test("D3a: an eyebrow equal to its component or section id is an internal label", () => {
  assert.equal(internalComponentLabel("revops_activation"), "revops activation");
  const ids = ["revops_activation", "spec-component-5"];
  for (const label of [
    "RevOps Activation",
    "REVOPS ACTIVATION",
    "Revops-Activation",
    "Spec Component 5",
  ])
    assert.equal(isInternalComponentLabel(label, ids), true, label);
  for (const label of ["Governed next actions", "RevOps", "", "Activation"])
    assert.equal(isInternalComponentLabel(label, ids), false, label);
  assert.equal(isInternalComponentLabel("Close Deals", ["close_deals"]), true);
  assert.equal(isInternalComponentLabel("Deal progression", ["deal_progression"]), true);
  assert.equal(isInternalComponentLabel("Governed Actions", ["governed_actions"]), true);
});
