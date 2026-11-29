/* L9_META
 * layer: test
 * role: contract_parity_test
 * status: active
 */

/**
 * Campaign 8, lane X-1 (RC2): the shared @quantum-l9/bot-interop rule set
 * carries the values SEO-Bot's content validator enforces. Until the validator
 * reads them from the shared package (lane SB-2), its local constants and the
 * shared ones must be equal, so neither can move alone.
 */

import {
  CONTENT_SLOTS,
  NO_REPEAT_RULE,
  type PageContentContractRoute,
  PRODUCER_BUILD_MECHANICS_TERMS,
  PRODUCER_CREDENTIAL_CLAIM_TOKENS,
  PRODUCER_MAGNITUDE_PHRASES,
  PRODUCER_PLACEHOLDER_MARKERS,
  PRODUCER_PRESENTATION_LIMITS,
  PRODUCER_SECTION_SUBSTANCE_MIN_WORDS,
} from "@quantum-l9/bot-interop";
import { describe, expect, it } from "vitest";
import {
  CREDENTIAL_CLAIM_TOKENS,
  MAGNITUDE_PHRASES,
  PRESENTATION_LIMITS,
  routeRequirementChecklist,
  SUBSTANCE_MIN_WORDS,
} from "../../src/build-intelligence/claim-grounding.js";
import {
  BUILD_MECHANICS_TERMS,
  DUPLICATE_MIN_WORDS,
  DUPLICATE_SIMILARITY,
} from "../../src/build-intelligence/content-duplication.js";

function bareRoute(): PageContentContractRoute {
  return {
    route_id: "home",
    path: "/",
    purpose: "Home",
    search_context: {
      primary_intent: "commercial",
      secondary_intents: [],
      primary_query: "q",
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: [],
    sections: [
      {
        section_id: "hero",
        component_class: "hero",
        objective: "Lead",
        slots: ["primary_offer"],
        content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
        allowed_fact_ids: [],
        proof_requirements: [],
        acceptance_tests: [],
      },
    ],
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

describe("SEO-Bot validator constants equal the shared rule set", () => {
  it("presentation limits", () => {
    expect({ ...PRESENTATION_LIMITS }).toEqual({ ...PRODUCER_PRESENTATION_LIMITS });
  });

  it("section substance floor", () => {
    expect(SUBSTANCE_MIN_WORDS).toBe(PRODUCER_SECTION_SUBSTANCE_MIN_WORDS);
    const checklist = routeRequirementChecklist(bareRoute());
    expect(checklist.sections.map((section) => section.min_words)).toEqual([
      PRODUCER_SECTION_SUBSTANCE_MIN_WORDS,
    ]);
  });

  it("credential tokens and magnitude phrases", () => {
    expect([...CREDENTIAL_CLAIM_TOKENS]).toEqual([...PRODUCER_CREDENTIAL_CLAIM_TOKENS]);
    expect([...MAGNITUDE_PHRASES]).toEqual([...PRODUCER_MAGNITUDE_PHRASES]);
  });

  it("placeholder markers, as the validator's checklist carries them", () => {
    expect([...routeRequirementChecklist(bareRoute()).placeholder_markers]).toEqual([
      ...PRODUCER_PLACEHOLDER_MARKERS,
    ]);
  });

  it("no-repeat thresholds and build-mechanics vocabulary", () => {
    expect(DUPLICATE_MIN_WORDS).toBe(NO_REPEAT_RULE.min_words);
    expect(DUPLICATE_SIMILARITY).toBe(NO_REPEAT_RULE.near_duplicate_similarity);
    expect([...BUILD_MECHANICS_TERMS]).toEqual([...PRODUCER_BUILD_MECHANICS_TERMS]);
  });

  it("content slot vocabulary", () => {
    expect(CONTENT_SLOTS).toHaveLength(11);
  });
});
