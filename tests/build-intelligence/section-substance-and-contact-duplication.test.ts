/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 8, SB-2a items 3, 4 and 6:
 *   - the output contract states the section-substance rule the validator
 *     enforces, and functional sections (form, CTA band, map, contact
 *     details) are exempt from the 10-word prose floor by component class;
 *   - sentences that only restate verified contact facts are left out of the
 *     duplicate comparison; everything else keeps the 0.6 / 8-word rule;
 *   - a realistic thin-facts five-route site passes every deterministic rule.
 */

import type {
  PageContentContractRoute,
  StructuredContentRoute,
  VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";
import { describe, expect, it } from "vitest";
import {
  FUNCTIONAL_COMPONENT_CLASSES,
  isFaqContractSection,
  isFunctionalContractSection,
  routeRequirementChecklist,
  SUBSTANCE_MIN_WORDS,
} from "../../src/build-intelligence/claim-grounding.js";
import {
  type ContentUnit,
  contentUnits,
  DUPLICATE_MIN_WORDS,
  DUPLICATE_SIMILARITY,
  findContentFindings,
  findContentReport,
} from "../../src/build-intelligence/content-duplication.js";
import { deterministicVerdict } from "../../src/build-intelligence/content-validator.js";
import { STRUCTURED_CONTENT_OUTPUT_CONTRACT } from "../../src/build-intelligence/schema-guards.js";
import {
  THIN_FACTS,
  THIN_FACTS_CONTRACT,
  THIN_FACTS_REPLIES,
} from "./fixtures/thin-facts-plumbing.js";

function contractRoute(
  routeId: string,
  sections: Array<{
    id: string;
    component: string;
    functional?: boolean;
    renderer?: string;
    slots?: Array<"service_overview" | "faq">;
  }>,
  facts: VerifiedBusinessFact[] = THIN_FACTS,
): PageContentContractRoute {
  return {
    route_id: routeId,
    path: `/${routeId}`,
    purpose: routeId,
    search_context: {
      primary_intent: "hire",
      secondary_intents: [],
      primary_query: `plumber ${routeId}`,
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: facts,
    sections: sections.map((spec) => ({
      section_id: spec.id,
      component_class: spec.component,
      objective: spec.id,
      slots: spec.slots ?? ["service_overview" as const],
      content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
      allowed_fact_ids: [],
      proof_requirements: [],
      acceptance_tests: [],
      ...(spec.functional === undefined ? {} : { functional: spec.functional }),
      ...(spec.renderer === undefined ? {} : { renderer: spec.renderer }),
    })),
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

const PROSE =
  "Harbor Lane Plumbing repairs water heaters, clears drains and fixes leaks for homes in Eastport.";

function route(
  routeId: string,
  sections: Array<{ id: string; blocks: StructuredContentRoute["sections"][number]["blocks"] }>,
): StructuredContentRoute {
  return {
    route_id: routeId,
    path: `/${routeId}`,
    metadata: { title: `Harbor Lane ${routeId}`, description: "Plumbing in Eastport, Maine." },
    sections: sections.map((section) => ({
      section_id: section.id,
      heading: `Heading for ${section.id}`,
      blocks: section.blocks,
    })),
    faqs: [],
    internal_links: [],
    schema_content_inputs: {},
  };
}

describe("section substance: the output contract tells the model the validator's rule", () => {
  it("no longer says an empty section is acceptable in general", () => {
    expect(STRUCTURED_CONTENT_OUTPUT_CONTRACT).not.toMatch(/a section with nothing to say/);
  });

  it(`states the ${SUBSTANCE_MIN_WORDS}-word floor and the functional-section exception`, () => {
    expect(STRUCTURED_CONTENT_OUTPUT_CONTRACT).toContain(
      `every other section needs at least ${SUBSTANCE_MIN_WORDS} words of prose in its blocks`,
    );
    expect(STRUCTURED_CONTENT_OUTPUT_CONTRACT).toMatch(
      /functional section — its component is a form, a CTA band, a map or\s+contact details/,
    );
  });
});

describe("section substance: functional sections are exempt by component class", () => {
  const sections = [
    { id: "hero", component: "hero" },
    { id: "form", component: "contact-form" },
    { id: "cta", component: "CTA Band" },
    { id: "map", component: "map" },
    { id: "details", component: "contact_details" },
  ];

  it("classifies form, CTA band, map and contact details as functional; hero is not", () => {
    const contract = contractRoute("contact", sections);
    expect(contract.sections.map(isFunctionalContractSection)).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
    const checklist = routeRequirementChecklist(contract);
    expect(checklist.sections.map((section) => section.min_words)).toEqual([
      SUBSTANCE_MIN_WORDS,
      0,
      0,
      0,
      0,
    ]);
  });

  it("a functional section with blocks: [] passes; a prose section with blocks: [] still fails", () => {
    const contract = contractRoute("contact", sections);
    const verdict = deterministicVerdict(
      route("contact", [
        { id: "hero", blocks: [] },
        { id: "form", blocks: [] },
        { id: "cta", blocks: [] },
        { id: "map", blocks: [] },
        { id: "details", blocks: [] },
      ]),
      contract,
    );
    expect(verdict.failed_requirements).toEqual([
      'contact: section "hero" has no substantive content',
    ]);
  });

  it("an explicit contract marker wins over the local list in both directions", () => {
    const contract = contractRoute("contact", [
      { id: "form", component: "contact_form", functional: false },
      { id: "widget", component: "booking-widget", functional: true },
    ]);
    const verdict = deterministicVerdict(
      route("contact", [
        { id: "form", blocks: [] },
        { id: "widget", blocks: [] },
      ]),
      contract,
    );
    expect(verdict.failed_requirements).toEqual([
      'contact: section "form" has no substantive content',
    ]);
  });

  it("the local list is the conservative one named in the lane", () => {
    expect([...FUNCTIONAL_COMPONENT_CLASSES].sort()).toEqual(
      [
        "booking_form",
        "confirmation",
        "contact_details",
        "contact_form",
        "contact_info",
        "cta",
        "cta_band",
        "cta_banner",
        "final_cta",
        "form",
        "lead_form",
        "location_map",
        "map",
        "quote_form",
        "service_area",
        "service_area_map",
      ].sort(),
    );
  });
});

describe("FAQ section: the contract's renderer decides when present", () => {
  it("renderer faq makes an FAQ section; any other renderer does not, whatever the slots", () => {
    const contract = contractRoute("help", [
      { id: "a", component: "prose", renderer: "faq" },
      { id: "b", component: "faq", renderer: "prose", slots: ["faq"] },
    ]);
    expect(contract.sections.map(isFaqContractSection)).toEqual([true, false]);
  });

  it("without a renderer, the component class or the faq slot is the fallback", () => {
    const contract = contractRoute("help", [
      { id: "a", component: "faq" },
      { id: "b", component: "prose", slots: ["faq"] },
      { id: "c", component: "prose" },
    ]);
    expect(contract.sections.map(isFaqContractSection)).toEqual([true, true, false]);
  });
});

describe("duplication: no-repeat scope (exact or reworded across routes fails; campaign 10 F-009)", () => {
  const contract = (id: string) => contractRoute(id, [{ id: "hero", component: "hero" }]);
  const ORIGINAL =
    "We start at the fixture, work out how far the blockage sits, and clear it with a cable sized for that pipe.";
  const REWORDED =
    "We start at the fixture, work out how far the blockage sits, then clear it with a cable sized for the pipe.";
  const one = (id: string, ...texts: string[]) =>
    route(id, [
      { id: "hero", blocks: texts.map((text) => ({ kind: "paragraph" as const, text })) },
    ]);

  it("the reworded pair is a near-duplicate, and a reworded repeat across routes fails", () => {
    const report = findContentReport(
      one("about", REWORDED),
      contract("about"),
      contentUnits(one("home", ORIGINAL), contract("home")),
    );
    expect(report.warnings).toEqual([]);
    expect(report.findings[0]).toMatch(
      /^DUPLICATE_CONTENT: sections\.hero\.blocks\[0\] \(paragraph\) repeats route "home" .*\((?!100%)\d+%/,
    );
  });

  it("an exact filler paragraph copied to a second route still fails", () => {
    const report = findContentReport(
      one("about", ORIGINAL),
      contract("about"),
      contentUnits(one("home", ORIGINAL)),
    );
    expect(report.warnings).toEqual([]);
    expect(report.findings.join(" ")).toMatch(
      /DUPLICATE_CONTENT: .* repeats route "home" .*\(100%/,
    );
  });

  it("a near-duplicate within one route still fails", () => {
    const report = findContentReport(one("home", ORIGINAL, REWORDED), contract("home"), []);
    expect(report.warnings).toEqual([]);
    expect(report.findings.join(" ")).toMatch(/DUPLICATE_CONTENT: sections\.hero\.blocks\[1\]/);
  });
});

describe("duplication: cross-route repeats are warnings only in functional sections", () => {
  const CTA_LINE =
    "Book a visit online or call us and we will confirm a time that suits your schedule.";
  const sections = [
    { id: "story", component: "prose" },
    { id: "cta", component: "cta" },
  ];
  const routeWith = (id: string, section: string, text: string, faqs: string[] = []) => ({
    ...route(id, [
      { id: "story", blocks: section === "story" ? [{ kind: "paragraph" as const, text }] : [] },
      { id: "cta", blocks: section === "cta" ? [{ kind: "paragraph" as const, text }] : [] },
    ]),
    faqs: faqs.map((answer) => ({ question: "How do I book a visit?", answer })),
  });
  const report = (first: StructuredContentRoute, second: StructuredContentRoute) =>
    findContentReport(
      second,
      contractRoute(second.route_id, sections),
      contentUnits(first, contractRoute(first.route_id, sections)),
    );

  it("the same CTA line in the CTA section of two routes is a warning", () => {
    const result = report(routeWith("home", "cta", CTA_LINE), routeWith("about", "cta", CTA_LINE));
    expect(result.findings).toEqual([]);
    expect(result.warnings.join(" ")).toMatch(/DUPLICATE_CONTENT: sections\.cta\.blocks\[0\]/);
  });

  it("the same FAQ answer on two routes fails (campaign 10, F-009)", () => {
    const result = report(
      routeWith("home", "none", "", [CTA_LINE]),
      routeWith("about", "none", "", [CTA_LINE]),
    );
    expect(result.warnings).toEqual([]);
    expect(result.findings.join(" ")).toMatch(/DUPLICATE_CONTENT: faqs\[0\]\.answer/);
  });

  it("the same line in a prose section of two routes still fails", () => {
    const result = report(
      routeWith("home", "story", CTA_LINE),
      routeWith("about", "story", CTA_LINE),
    );
    expect(result.warnings).toEqual([]);
    expect(result.findings.join(" ")).toMatch(/DUPLICATE_CONTENT: sections\.story\.blocks\[0\]/);
  });

  it("a line repeated from a prose section into a CTA section still fails (both must be functional or FAQ)", () => {
    const result = report(
      routeWith("home", "story", CTA_LINE),
      routeWith("about", "cta", CTA_LINE),
    );
    expect(result.warnings).toEqual([]);
    expect(result.findings).toHaveLength(1);
  });

  it("an earlier route's units without a contract are never tolerated", () => {
    const result = findContentReport(
      routeWith("about", "cta", CTA_LINE),
      contractRoute("about", sections),
      contentUnits(routeWith("home", "cta", CTA_LINE)),
    );
    expect(result.warnings).toEqual([]);
    expect(result.findings).toHaveLength(1);
  });
});

describe("duplication: verified contact-fact sentences are exempt; everything else is not", () => {
  const CONTACT = "Call Harbor Lane Plumbing at (555) 010-4477, Monday to Friday, 8am to 5pm.";
  const contract = (id: string) => contractRoute(id, [{ id: "hero", component: "hero" }]);
  const accepted = (other: StructuredContentRoute): ContentUnit[] => contentUnits(other);

  it("keeps the threshold and unit size unchanged", () => {
    expect(DUPLICATE_SIMILARITY).toBe(0.6);
    expect(DUPLICATE_MIN_WORDS).toBe(8);
  });

  it("the same contact line on two routes is not a duplicate", () => {
    const first = route("home", [{ id: "hero", blocks: [{ kind: "paragraph", text: CONTACT }] }]);
    const second = route("about", [{ id: "hero", blocks: [{ kind: "paragraph", text: CONTACT }] }]);
    expect(findContentFindings(second, contract("about"), accepted(first))).toEqual([]);
  });

  it("the same contact line twice within one route is not a duplicate", () => {
    const single = route("home", [
      {
        id: "hero",
        blocks: [
          { kind: "paragraph", text: CONTACT },
          { kind: "paragraph", text: PROSE },
          { kind: "paragraph", text: CONTACT },
        ],
      },
    ]);
    expect(findContentFindings(single, contract("home"), [])).toEqual([]);
  });

  it("a paragraph copied across two routes is still a duplicate", () => {
    const first = route("home", [{ id: "hero", blocks: [{ kind: "paragraph", text: PROSE }] }]);
    const second = route("about", [{ id: "hero", blocks: [{ kind: "paragraph", text: PROSE }] }]);
    expect(findContentFindings(second, contract("about"), accepted(first)).join(" ")).toMatch(
      /^DUPLICATE_CONTENT: sections\.hero\.blocks\[0\] \(paragraph\) repeats route "home"/,
    );
  });

  it("a contact line does not shield copied prose in the same block", () => {
    const text = `${CONTACT} ${PROSE}`;
    const first = route("home", [{ id: "hero", blocks: [{ kind: "paragraph", text }] }]);
    const second = route("about", [{ id: "hero", blocks: [{ kind: "paragraph", text }] }]);
    expect(findContentFindings(second, contract("about"), accepted(first)).join(" ")).toMatch(
      /DUPLICATE_CONTENT/,
    );
  });

  it("a sentence with a claim beyond the contact facts is compared as before", () => {
    const text =
      "Call Harbor Lane Plumbing at (555) 010-4477 for fast, friendly and affordable plumbing work.";
    const first = route("home", [{ id: "hero", blocks: [{ kind: "paragraph", text }] }]);
    const second = route("about", [{ id: "hero", blocks: [{ kind: "paragraph", text }] }]);
    expect(findContentFindings(second, contract("about"), accepted(first)).join(" ")).toMatch(
      /DUPLICATE_CONTENT/,
    );
  });
});

describe("thin-facts five-route site (realistic replies) passes every deterministic rule", () => {
  it("each route has no unsupported claim, no requirement failure and no copy finding", () => {
    const acceptedUnits: ContentUnit[] = [];
    const report: Record<string, string[]> = {};
    THIN_FACTS_REPLIES.forEach((reply, index) => {
      const contract = THIN_FACTS_CONTRACT[index] as PageContentContractRoute;
      const verdict = deterministicVerdict(reply, contract);
      report[reply.route_id] = [
        ...verdict.unsupported_claims,
        ...verdict.failed_requirements,
        ...findContentFindings(reply, contract, acceptedUnits),
      ];
      acceptedUnits.push(...contentUnits(reply));
    });
    expect(report).toEqual({
      home: [],
      "water-heaters": [],
      "drain-cleaning": [],
      about: [],
      contact: [],
    });
  });

  it("the same site with an invented credential and copied filler fails on exactly those", () => {
    const tampered = structuredClone(THIN_FACTS_REPLIES);
    const about = tampered[3] as StructuredContentRoute;
    const story = about.sections[1] as StructuredContentRoute["sections"][number];
    story.blocks.push({
      kind: "paragraph",
      text: "We are fully licensed and bring over 20 years of experience to every job.",
    });
    const contact = tampered[4] as StructuredContentRoute;
    const hero = (tampered[0] as StructuredContentRoute).sections[0];
    (contact.sections[0] as StructuredContentRoute["sections"][number]).blocks.push(
      ...(hero?.blocks.slice(0, 1) ?? []),
    );

    const acceptedUnits: ContentUnit[] = [];
    const findings: string[] = [];
    tampered.forEach((reply, index) => {
      const contract = THIN_FACTS_CONTRACT[index] as PageContentContractRoute;
      const verdict = deterministicVerdict(reply, contract);
      findings.push(
        ...verdict.unsupported_claims,
        ...verdict.failed_requirements,
        ...findContentFindings(reply, contract, acceptedUnits),
      );
      acceptedUnits.push(...contentUnits(reply));
    });
    const text = findings.join("\n");
    expect(text).toMatch(/about: unsupported credential\/guarantee claim "licensed"/);
    expect(text).toMatch(/about: unsupported years of experience claim "20 years"/);
    expect(text).toMatch(/DUPLICATE_CONTENT: .* repeats route "home"/);
    expect(text).toMatch(/about: unsupported magnitude claim "years of experience"/);
    expect(findings).toHaveLength(4);
  });
});
