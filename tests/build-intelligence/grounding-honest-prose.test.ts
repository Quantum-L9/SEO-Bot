/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 8, SB-2a: the deterministic grounding and copy-hygiene rules match
 * whole words and read claim context, so honest, non-claim prose passes —
 * while every defect the rules exist to catch (invented credentials, invented
 * numbers and tenure, invented guarantees, placeholder text, build-mechanics
 * leakage) still fails.
 */

import type {
  PageContentContractRoute,
  StructuredContentRoute,
  VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";
import { describe, expect, it } from "vitest";
import {
  checkRouteGrounding,
  PLACEHOLDER_MARKER_RULES,
  placeholderRuleHits,
  verifiedUrlHosts,
} from "../../src/build-intelligence/claim-grounding.js";
import { findContentFindings } from "../../src/build-intelligence/content-duplication.js";

function fact(fact_id: string, key: string, value: VerifiedBusinessFact["value"]) {
  return { fact_id, key, value, verified: true as const, source_refs: ["crm:1"] };
}

const SITE = "https://harborlaneplumbing.com";

const FACTS: VerifiedBusinessFact[] = [
  fact("f-name", "business_name", "Harbor Lane Plumbing"),
  fact("f-phone", "phone", "(555) 010-4477"),
  fact("f-area", "service_area", "Eastport, Maine"),
  fact("f-site", "site_url", SITE),
];

function contractRoute(facts: VerifiedBusinessFact[] = FACTS): PageContentContractRoute {
  return {
    route_id: "home",
    path: "/",
    purpose: "primary landing page",
    search_context: {
      primary_intent: "hire a plumber",
      secondary_intents: [],
      primary_query: "plumber eastport",
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: facts,
    sections: [
      {
        section_id: "hero",
        component_class: "hero",
        objective: "state the offer",
        slots: ["primary_offer"],
        content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
        allowed_fact_ids: facts.map((item) => item.fact_id),
        proof_requirements: [],
        acceptance_tests: [],
      },
    ],
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

/** Neutral second sentence so a short case still clears the 10-word floor. */
const NEUTRAL = "Harbor Lane Plumbing explains the repair options before any work begins.";

function route(sentence: string): StructuredContentRoute {
  return {
    route_id: "home",
    path: "/",
    metadata: { title: "Plumbing in Eastport", description: "Harbor Lane Plumbing, Eastport." },
    sections: [
      {
        section_id: "hero",
        heading: "Plumbing repairs in Eastport",
        blocks: [{ kind: "paragraph", text: `${sentence} ${NEUTRAL}` }],
      },
    ],
    faqs: [],
    internal_links: [],
    schema_content_inputs: {},
  };
}

function allFindings(sentence: string, facts: VerifiedBusinessFact[] = FACTS): string[] {
  const contract = contractRoute(facts);
  const verdict = checkRouteGrounding(route(sentence), contract);
  return [
    ...verdict.unsupportedClaims,
    ...verdict.failures,
    ...findContentFindings(route(sentence), contract, []),
  ];
}

describe("honest, non-claim prose passes the deterministic rules (the nine audit sentences)", () => {
  it("1. a negated warranty is not a warranty claim", () => {
    expect(
      allFindings("We do not offer a warranty beyond what the manufacturer provides."),
    ).toEqual([]);
  });

  it("2. a negated guarantee is not a guarantee claim", () => {
    expect(allFindings("We cannot guarantee a time for same-week work.")).toEqual([]);
  });

  it("3. 'unlicensed' does not contain the word 'licensed'", () => {
    expect(allFindings("Never hire an unlicensed plumber for gas work.")).toEqual([]);
  });

  it("4. a product's age in years is not the business's tenure", () => {
    expect(
      allFindings("A tank water heater older than 10 years is near the end of its service life."),
    ).toEqual([]);
  });

  it("5. opening days per week is not a response-time claim", () => {
    expect(allFindings("The office is open 5 days a week for service calls.")).toEqual([]);
  });

  it("6. the business's verified site URL is neither a claim nor build mechanics", () => {
    expect(allFindings(`Visit ${SITE} to book.`)).toEqual([]);
  });

  it("7. a same-day visit hedged on the schedule promises nothing", () => {
    expect(allFindings("We will come the same day when the schedule allows.")).toEqual([]);
  });

  it("8. the English word 'todo' is not a TODO placeholder marker", () => {
    expect(allFindings("It is on our todo list for spring.")).toEqual([]);
  });

  it("9. a negated price is still an unverified price figure (kept failing; CTO-QUESTION raised)", () => {
    // Decision recorded in the PR: a dollar figure in customer copy, negated
    // or not, puts a price before the reader that no verified fact supports
    // ("not a flat $99 special" anchors $99). The price rule is unchanged.
    expect(allFindings("This is not a flat $99 special.").join(" ")).toMatch(/price claim "\$99"/);
  });
});

describe("the protected defects still fail", () => {
  it("an invented licence and insurance claim", () => {
    const findings = allFindings("We are a licensed and insured plumbing company.").join(" ");
    expect(findings).toMatch(/"licensed"/);
    expect(findings).toMatch(/"insured"/);
  });

  it("an intensifier is not a negation: 'not only licensed but insured' is a claim", () => {
    const findings = allFindings("We are not only licensed but insured.").join(" ");
    expect(findings).toMatch(/"licensed"/);
    expect(findings).toMatch(/"insured"/);
  });

  it("a negation in an earlier clause does not cover a later claim", () => {
    expect(allFindings("No job is too small, and every repair is guaranteed.").join(" ")).toMatch(
      /"guaranteed"/,
    );
  });

  it("invented tenure: 'over 20 years of experience' with no such fact", () => {
    expect(allFindings("We bring over 20 years of experience to every job.").join(" ")).toMatch(
      /years of experience claim "20 years"/,
    );
  });

  it("invented tenure stated as 'we have' still fails", () => {
    expect(
      allFindings("For over 35 years we have fixed leaks across Eastport, Maine.").join(" "),
    ).toMatch(/35/);
  });

  it("an invented guarantee: '100% satisfaction guaranteed'", () => {
    expect(allFindings("Every repair comes with 100% satisfaction guaranteed.").join(" ")).toMatch(
      /"guaranteed"/,
    );
  });

  it("a hedge does not neutralize a warranty (only availability accepts a hedge)", () => {
    expect(
      allFindings("Every repair carries a warranty when the schedule allows.").join(" "),
    ).toMatch(/"warranty"/);
  });

  it("an unhedged same-day promise still fails", () => {
    expect(allFindings("We offer same-day service on every call.").join(" ")).toMatch(/"same-day"/);
  });

  it("an invented response time still fails", () => {
    expect(allFindings("We arrive within 2 hours on every service call.").join(" ")).toMatch(
      /response time claim/,
    );
  });

  it("a meeting length in one clause is not a response time in the next (AUD2-S7d)", () => {
    expect(
      allFindings("We start with a 30-minute call; we send a written response afterwards.").join(
        " ",
      ),
    ).not.toMatch(/response time claim/);
    expect(
      allFindings("We start with a 30-minute call, then send a written response.").join(" "),
    ).not.toMatch(/response time claim/);
  });

  it("a response time in the same clause still fails", () => {
    expect(allFindings("We guarantee a 30-minute response to every request.").join(" ")).toMatch(
      /response time claim/,
    );
  });

  it("'Lorem ipsum' is placeholder content", () => {
    expect(allFindings("Lorem ipsum dolor sit amet.").join(" ")).toMatch(
      /placeholder content "lorem ipsum"/,
    );
  });

  it("'TBD' is placeholder content", () => {
    expect(allFindings("Service hours are TBD.").join(" ")).toMatch(/placeholder content "tbd"/);
  });

  it("a TODO marker, written as a marker, is placeholder content", () => {
    expect(allFindings("TODO add the service area here.").join(" ")).toMatch(
      /placeholder content "todo"/,
    );
    expect(allFindings("todo: add the service area here.").join(" ")).toMatch(
      /placeholder content "todo"/,
    );
  });

  it("a masked value is placeholder content", () => {
    expect(allFindings("Call us at 555-XXXX today.").join(" ")).toMatch(
      /placeholder content "xxxx"/,
    );
  });

  it("'webhook' in customer copy is build-mechanics leakage", () => {
    expect(
      allFindings("Your request goes straight to our webhook so we see it quickly.").join(" "),
    ).toMatch(/BUILD_MECHANICS_IN_COPY: .* says "webhook"/);
  });

  it("a URL whose host is not a verified fact still reads as build mechanics", () => {
    expect(allFindings("Visit https://book-now.example.io to book.").join(" ")).toMatch(
      /says "https"/,
    );
  });

  it("a verified site URL does not license the word 'https' in prose", () => {
    expect(allFindings("Every form submits over a verified HTTPS connection.").join(" ")).toMatch(
      /says "https"/,
    );
  });

  it("a verified credential is grounded when a fact asserts it", () => {
    const facts = [...FACTS, fact("f-lic", "licence", "Licensed master plumber, Maine")];
    expect(allFindings("Harbor Lane Plumbing is licensed in Maine.", facts)).toEqual([]);
  });
});

describe("verified URL hosts", () => {
  it("reads a host from a URL with trailing punctuation", () => {
    expect([...verifiedUrlHosts([fact("f", "site_url", `${SITE}.`)])]).toEqual([
      "harborlaneplumbing.com",
    ]);
  });

  it("stays linear on a fact value with a long run of punctuation (CodeQL polynomial-regex alert)", () => {
    const hostile = `a.co${"!".repeat(50_000)}x`;
    const started = performance.now();
    verifiedUrlHosts([fact("f", "note", hostile)]);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("placeholder marker rules (swappable for the shared X-1 list)", () => {
  it("the local list is matched as tokens", () => {
    expect(PLACEHOLDER_MARKER_RULES.every((rule) => rule.match === "token")).toBe(true);
  });

  it("a whole-value rule hits a field that is only the marker, not prose containing it", () => {
    const rule = { marker: "N/A", match: "whole_value" as const };
    expect(placeholderRuleHits(rule, "N/A", ["Heading", " n/a "])).toBe(true);
    expect(
      placeholderRuleHits(rule, "Pricing is n/a for gas work.", ["Pricing is n/a for gas work."]),
    ).toBe(false);
  });
});
