/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 8 lane LIVE-2: live run c8-live-2 (2026-12-01) failed in
 * redesign-content-authority. The blueprint required the entity "lead
 * endpoint" on /contact (from the spec's page purpose, "Until a verified HTTPS
 * lead endpoint and matching contact_form route exist, …"); the copy gate
 * forbids "endpoint" (BUILD_MECHANICS_IN_COPY); the coverage check requires
 * every entity literally. After its one bounded repair the route was terminal
 * (422 CONTENT_REQUIREMENT_UNSATISFIED), with the content call already spent.
 *
 * These tests reproduce it from the quoted strings and prove that state can no
 * longer reach a structured-content call, and that the recorded QAP
 * requirements are satisfiable route by route. Fake transports only.
 */

import { readFileSync } from "node:fs";
import {
  type ArtifactRef,
  FIRST_PARTY_AUTHORITY_SCHEMA,
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  type SEOContentBlueprintRoute,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
  type VerifiedBusinessFact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import {
  checkRouteGrounding,
  unsatisfiedProofRequirements,
} from "../../src/build-intelligence/claim-grounding.js";
import { findContentFindings } from "../../src/build-intelligence/content-duplication.js";
import {
  blueprintRequirementConflicts,
  contractRequirementConflicts,
  describeReclassifiedEntity,
  describeRequirementConflict,
  reclassifyComposedEntities,
  resolveBlueprintRoute,
} from "../../src/build-intelligence/requirement-satisfiability.js";
import { batchOutputContract } from "../../src/build-intelligence/seo-blueprint-output-contract.js";
import {
  createSEOContentBlueprint,
  createSEOContentBlueprintWithEvidence,
} from "../../src/build-intelligence/seo-content-blueprint.js";
import {
  createStructuredContentPackageWithEvidence,
  PageContentContractInvalidError,
} from "../../src/build-intelligence/structured-content.js";
import type { LlmService } from "../../src/services/llm.js";
import { THIN_FACTS_CONTRACT } from "./fixtures/thin-facts-plumbing.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/* ── The live strings (c8-live-2, /contact) ─────────────────────────────────── */

const CONTACT_PURPOSE =
  "Explain engagement options and genuine contact availability honestly. Until a verified HTTPS lead endpoint and matching contact_form route exist, do not render a live booking CTA, submission or invented email. Preview only.";
const FIRST_DRAFT_ITEM =
  "Contact availability is preview only until a verified lead endpoint exists.";
const REPAIRED_ITEM = "Contact availability is preview only until a verified lead source exists.";

const FACTS: VerifiedBusinessFact[] = [
  { key: "business_name", value: "Quantum AI Partners" },
  { key: "service_1", value: "CRM Transformation" },
].map((fact) => ({
  fact_id: `fact-${fact.key}`,
  key: fact.key,
  value: fact.value,
  verified: true as const,
  source_refs: [`domain_spec:business_facts.${fact.key}`],
}));

const dummyRef: ArtifactRef = {
  artifact_type: "website_build_blueprint",
  artifact_id: "x",
  payload_digest: "y",
};

function contactRoute(entities: string[]): PageContentContractRoute {
  return {
    route_id: "/contact",
    path: "/contact",
    purpose: CONTACT_PURPOSE,
    search_context: {
      primary_intent: "contact",
      secondary_intents: [],
      primary_query: "contact quantum ai partners",
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: FACTS,
    sections: [
      {
        section_id: "spec-component-1",
        component_class: "contact_availability",
        objective: "contact availability",
        slots: [],
        content_requirements: { requirement_ids: [], topics: [], entities, questions: [] },
        allowed_fact_ids: FACTS.map((fact) => fact.fact_id),
        proof_requirements: [],
        acceptance_tests: [],
      },
    ],
    internal_link_requirements: [],
    forbidden_claims: ["a live interactive 3D demo or a deployed customer graph"],
    acceptance_tests: [],
  };
}

function contract(route: PageContentContractRoute): PageContentContractArtifact {
  const payload: PageContentContractV1 = {
    schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
    compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
    inputs: {
      website_build_blueprint: dummyRef,
      seo_content_blueprint: { ...dummyRef, artifact_type: "seo_content_blueprint" },
      business_facts_digest: "abc",
    },
    routes: [route],
  };
  return sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: "qap",
    build_id: "c8-live-2",
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload,
  });
}

/** The /contact copy, with the given list item. */
function contactCopy(item: string): StructuredContentRoute {
  return {
    route_id: "/contact",
    path: "/contact",
    metadata: {
      title: "Contact Quantum AI Partners",
      description: "Talk to Quantum AI Partners about CRM Transformation.",
    },
    sections: [
      {
        section_id: "spec-component-1",
        heading: "Talk to Quantum AI Partners",
        blocks: [
          {
            kind: "paragraph",
            text: "Quantum AI Partners scopes each engagement around the records your team already keeps.",
          },
          { kind: "bullets", items: ["Scoped engagements.", "Human approval first.", item] },
        ],
      },
    ],
    faqs: [],
    internal_links: [],
  } as unknown as StructuredContentRoute;
}

/* ── 1. The live failure, reproduced ─────────────────────────────────────────── */

describe("c8-live-2 /contact: a required entity the copy rule forbids", () => {
  const route = contactRoute(["lead endpoint"]);

  it("is unsatisfiable as specified: each draft fails one of the two rules", () => {
    // The first draft carries the entity, and the build-mechanics rule fires.
    const draft = findContentFindings(contactCopy(FIRST_DRAFT_ITEM), route, []);
    expect(draft.some((finding) => finding.startsWith("BUILD_MECHANICS_IN_COPY"))).toBe(true);
    expect(draft.join("\n")).toContain('says "endpoint"');
    // The repair removes the word, and the required entity is then missing.
    const repaired = contactCopy(REPAIRED_ITEM);
    expect(findContentFindings(repaired, route, [])).toEqual([]);
    expect(checkRouteGrounding(repaired, route).failures).toContain(
      '/contact: required entity "lead endpoint" is not represented',
    );
  });

  it("is named as a build-mechanics contradiction before any copy exists", () => {
    const conflicts = contractRequirementConflicts(route);
    expect(conflicts).toEqual([
      {
        route_id: "/contact",
        location: "sections.spec-component-1.content_requirements.entities[0]",
        requirement: "lead endpoint",
        rule: "build_mechanics",
        conflicts_with: "endpoint",
      },
    ]);
    expect(describeRequirementConflict(conflicts[0])).toBe(
      'route "/contact" sections.spec-component-1.content_requirements.entities[0] requires "lead endpoint", ' +
        'which the build-mechanics copy rule (BUILD_MECHANICS_IN_COPY) forbids ("endpoint")',
    );
  });

  it("can no longer reach structured content: typed contract error, zero LLM calls", async () => {
    let calls = 0;
    const llm = new Proxy(
      {},
      {
        get: () => () => {
          calls += 1;
          throw new Error("no LLM call may be made for an unsatisfiable contract");
        },
      },
    ) as LlmService;
    const error = await createStructuredContentPackageWithEvidence(
      { client_id: "qap", build_id: "c8-live-2", page_content_contract: contract(route) },
      { llm, resume: false },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PageContentContractInvalidError);
    expect(error).toMatchObject({ code: "PAGE_CONTENT_CONTRACT_INVALID" });
    const message = (error as Error).message;
    expect(message).toMatch(/^CONTENT_REQUIREMENT_CONTRADICTION: /);
    expect(message).toContain('route "/contact"');
    expect(message).toContain('requires "lead endpoint"');
    expect(message).toContain("BUILD_MECHANICS_IN_COPY");
    expect(calls).toBe(0);
  });

  it("names a forbidden-claim requirement the same way; the section's own name is no contradiction", () => {
    // LIVE-F-4 (c9-live-4): an entity equal to the section's component name
    // is satisfiable by prose, which INTERNAL_LABEL never rejects; see
    // requirement-satisfiability-copy-rules.test.ts.
    const conflicts = contractRequirementConflicts(
      contactRoute([
        "a live interactive 3D demo or a deployed customer graph",
        "Contact Availability",
      ]),
    );
    expect(conflicts.map((conflict) => [conflict.rule, conflict.conflicts_with])).toEqual([
      ["forbidden_claim", "a live interactive 3D demo or a deployed customer graph"],
    ]);
  });

  it("a build-mechanics word a verified fact uses is not a contradiction", () => {
    const grounded = contactRoute(["API endpoint"]);
    grounded.business_facts = [
      ...FACTS,
      {
        fact_id: "fact-product",
        key: "product",
        value: "A metered API endpoint for CRM enrichment",
        verified: true,
        source_refs: ["domain_spec:business_facts.product"],
      },
    ];
    expect(contractRequirementConflicts(grounded)).toEqual([]);
  });
});

/* ── 2. Blueprint acceptance: the entity never reaches the contract ─────────── */

function blueprintRoute(
  overrides: Partial<SEOContentBlueprintRoute> = {},
): SEOContentBlueprintRoute {
  return {
    route_id: "contact",
    path: "/contact",
    search_intent: { primary: "contact", secondary: [], journey_stage: "transactional" },
    targets: {
      primary_query: "contact quantum ai partners",
      supporting_queries: [],
      topics: ["engagement options"],
      entities: ["Quantum AI Partners", "lead endpoint"],
    },
    requirements: [
      {
        requirement_id: "contact-options",
        target_slots: ["conversion"],
        placement: "FIRST_MATCH",
        required_topics: ["engagement options", "strategy conversation"],
        required_entities: ["Quantum AI Partners"],
        questions: [],
        proof_needed: [],
        required: true,
      },
      {
        requirement_id: "contact-honesty",
        target_slots: ["trust"],
        placement: "FIRST_MATCH",
        required_topics: ["contact availability stated honestly", "verified HTTPS lead endpoint"],
        required_entities: ["lead endpoint"],
        questions: [],
        proof_needed: ["do not invent an email address or a live booking form"],
        required: true,
      },
    ],
    competitive_gaps: [],
    internal_links: [],
    aeo_geo: { answer_targets: [], schema_requirements: [] },
    metadata: { title_requirements: [], description_requirements: [] },
    forbidden_claims: ["a live interactive 3D demo or a deployed customer graph"],
    acceptance_tests: ["No invented email or live booking form"],
    ...overrides,
  };
}

const CONTACT_REQUEST_ROUTE = { route_id: "contact", path: "/contact", purpose: CONTACT_PURPOSE };

/** Phase A answers the intent plan; every batch call answers with `reply(attempt)`. */
function blueprintLlm(reply: (attempt: number) => SEOContentBlueprintRoute): {
  llm: LlmService;
  batchCalls: () => number;
  batchPrompts: string[];
} {
  let batch = 0;
  const batchPrompts: string[] = [];
  const llm = {
    strategizeJson: async (args: { userPrompt: string; validate: (v: unknown) => unknown }) => {
      const prompt = JSON.parse(args.userPrompt) as { task: string };
      if (prompt.task === "global_route_intent_plan") {
        return args.validate({
          routes: [
            {
              route_id: "contact",
              primary_query: "contact quantum ai partners",
              primary_intent: "contact",
              journey_stage: "transactional",
            },
          ],
        });
      }
      // One bounded repair, exactly as LlmService.strategizeJson: a rejected
      // reply is retried once, and a second rejection is thrown.
      batchPrompts.push(args.userPrompt);
      batch += 1;
      try {
        return args.validate({ routes: [reply(1)] });
      } catch {
        batch += 1;
        return args.validate({ routes: [reply(2)] });
      }
    },
  } as unknown as LlmService;
  return { llm, batchCalls: () => batch, batchPrompts };
}

function firstPartyRequest(extraFacts: VerifiedBusinessFact[] = []) {
  return {
    client_id: "qap",
    build_id: "c8-live-2",
    first_party_authority: {
      schema: FIRST_PARTY_AUTHORITY_SCHEMA,
      market_research: "not_requested" as const,
      domain_spec_digest: "a".repeat(64),
      donor_count: 0 as const,
    },
    routes: [CONTACT_REQUEST_ROUTE],
    business_facts: [...FACTS, ...extraFacts],
  };
}

/**
 * A verified fact that NAMES the forbidden phrase, so an entity carrying it
 * stays a literal entity (LIVE-F-9: an entity no fact names is a topic). The
 * #193 repair path is the literal-named-entity path.
 */
const NAMING_FACT: VerifiedBusinessFact = {
  fact_id: "fact-demo_policy",
  key: "demo_policy",
  value: "We never present a live interactive 3D demo or a deployed customer graph as available.",
  verified: true,
  source_refs: ["domain_spec:business_facts.demo_policy"],
};

describe("blueprint acceptance: requirements are satisfiable by construction", () => {
  it("drops every build-mechanics requirement with a recorded warning, without a repair call", async () => {
    const { llm, batchCalls } = blueprintLlm(() => blueprintRoute());
    const { artifact, evidence } = await createSEOContentBlueprintWithEvidence(
      firstPartyRequest(),
      { llm },
    );
    const sealed = artifact.payload.routes[0];
    expect(batchCalls()).toBe(1);
    expect(sealed.targets.entities).toEqual(["Quantum AI Partners"]);
    const honesty = sealed.requirements.find((r) => r.requirement_id === "contact-honesty");
    expect(honesty?.required_entities).toEqual([]);
    expect(honesty?.required_topics).toEqual(["contact availability stated honestly"]);
    // "invent" is not the build-mechanics word "invented": the proof stays.
    expect(honesty?.proof_needed).toEqual([
      "do not invent an email address or a live booking form",
    ]);
    // Acceptance tests are not copy requirements and are kept as written.
    expect(sealed.acceptance_tests).toEqual(["No invented email or live booking form"]);
    expect(blueprintRequirementConflicts(sealed, FACTS)).toEqual([]);
    // LIVE-F-9: no verified fact names "lead endpoint", so it is first covered
    // as a topic, and as a topic the build-mechanics check still drops it.
    expect(evidence.requirement_warnings).toEqual([
      'REQUIREMENT_RECLASSIFIED: route "contact" targets.entities[1] "lead endpoint" is not named in the verified facts (business name, services, offers, stages, products), so it is covered as a topic, by its words, in targets.topics',
      'REQUIREMENT_RECLASSIFIED: route "contact" requirements[contact-honesty].required_entities[0] "lead endpoint" is not named in the verified facts (business name, services, offers, stages, products), so it is covered as a topic, by its words, in requirements[contact-honesty].required_topics',
      'REQUIREMENT_DROPPED: route "contact" targets.topics[1] requires "lead endpoint", which the build-mechanics copy rule (BUILD_MECHANICS_IN_COPY) forbids ("endpoint"); a requirement no copy can satisfy is not a requirement',
      'REQUIREMENT_DROPPED: route "contact" requirements[contact-honesty].required_topics[1] requires "verified HTTPS lead endpoint", which the build-mechanics copy rule (BUILD_MECHANICS_IN_COPY) forbids ("endpoint"); a requirement no copy can satisfy is not a requirement',
      'REQUIREMENT_DROPPED: route "contact" requirements[contact-honesty].required_topics[2] requires "lead endpoint", which the build-mechanics copy rule (BUILD_MECHANICS_IN_COPY) forbids ("endpoint"); a requirement no copy can satisfy is not a requirement',
    ]);
  });

  it("sends a forbidden-claim requirement back through the one bounded repair", async () => {
    const contradicted = blueprintRoute({
      targets: {
        primary_query: "contact quantum ai partners",
        supporting_queries: [],
        topics: [],
        entities: ["a live interactive 3D demo or a deployed customer graph"],
      },
    });
    const { llm, batchCalls } = blueprintLlm((attempt) =>
      attempt === 1 ? contradicted : blueprintRoute(),
    );
    const { artifact } = await createSEOContentBlueprintWithEvidence(
      firstPartyRequest([NAMING_FACT]),
      { llm },
    );
    expect(batchCalls()).toBe(2);
    expect(artifact.payload.routes[0].targets.entities).toEqual(["Quantum AI Partners"]);
  });

  it("fails the batch typed, naming route, requirement and rule, when the repair still contradicts", async () => {
    const contradicted = blueprintRoute({
      targets: {
        primary_query: "contact quantum ai partners",
        supporting_queries: [],
        topics: [],
        entities: ["a live interactive 3D demo or a deployed customer graph"],
      },
    });
    const { llm, batchCalls } = blueprintLlm(() => contradicted);
    const error = await createSEOContentBlueprint(firstPartyRequest([NAMING_FACT]), { llm }).catch(
      (caught: unknown) => caught,
    );
    expect(batchCalls()).toBe(2);
    expect(error).toMatchObject({ code: "SEO_CONTENT_BLUEPRINT_BATCH_INVALID" });
    expect((error as Error).message).toContain(
      'route "contact" targets.entities[0] requires "a live interactive 3D demo or a deployed customer graph", ' +
        "which the route's forbidden-claim rule forbids",
    );
  });

  it("tells the model a route purpose is guidance, not a source of required phrases", async () => {
    const { llm, batchPrompts } = blueprintLlm(() => blueprintRoute());
    await createSEOContentBlueprint(firstPartyRequest(), { llm });
    const prompt = JSON.parse(batchPrompts[0]) as {
      current_batch: Array<{ purpose: string }>;
      output_contract: { route_shape: { requirements: Array<Record<string, string[]>> } };
    };
    // The business meaning still reaches the model, as the route's purpose.
    expect(prompt.current_batch[0].purpose).toBe(CONTACT_PURPOSE);
    const entityHint = prompt.output_contract.route_shape.requirements[0].required_entities[0];
    expect(entityHint).toContain("A route's purpose is guidance for the writer");
    expect(entityHint).toContain("endpoint, webhook, https, invented, placeholder");
    expect(JSON.stringify(batchOutputContract().route_shape)).toContain(
      "never a phrase this route lists in forbidden_claims",
    );
  });
});

/* ── 2b. c8-live-3: a requirement that PROHIBITS a forbidden claim ───────────
 * Live run c8-live-3 (2026-12-01) failed SEO_CONTENT_BLUEPRINT_BATCH_INVALID
 * after its bounded repair: three /crm-transformation requirements were read
 * as demanding the route's forbidden claims, though each prohibits them. They
 * are topics and proof, held to their words, never to the phrase.
 */

const CRM_FORBIDDEN = ["deployed interactive graph", "live demo"];
const CRM_OVERVIEW_PROOF =
  "description of enrichment and relationship visualization without claiming a deployed interactive graph";
const CRM_PROCESS_PROOF = "description of the transformation steps without claiming a live demo";
const CRM_FAQ_TOPIC = "no live demo claim";

function crmBlueprintRoute(
  overrides: Partial<SEOContentBlueprintRoute> = {},
): SEOContentBlueprintRoute {
  const requirement = (
    requirement_id: string,
    fields: Partial<SEOContentBlueprintRoute["requirements"][number]>,
  ): SEOContentBlueprintRoute["requirements"][number] => ({
    requirement_id,
    target_slots: [requirement_id === "crm-faq" ? "faq" : "service_overview"],
    placement: "FIRST_MATCH",
    required_topics: [],
    required_entities: [],
    questions: [],
    proof_needed: [],
    required: true,
    ...fields,
  });
  return blueprintRoute({
    targets: {
      primary_query: "crm transformation",
      supporting_queries: [],
      topics: [],
      entities: ["Quantum AI Partners"],
    },
    requirements: [
      requirement("crm-service-overview", { proof_needed: [CRM_OVERVIEW_PROOF] }),
      requirement("crm-process", { proof_needed: [CRM_PROCESS_PROOF] }),
      requirement("crm-faq", { required_topics: [CRM_FAQ_TOPIC] }),
    ],
    forbidden_claims: CRM_FORBIDDEN,
    acceptance_tests: [],
    ...overrides,
  });
}

function crmContractRoute(): PageContentContractRoute {
  const section = (
    section_id: string,
    topics: string[],
    proof_requirements: string[],
  ): PageContentContractRoute["sections"][number] => ({
    section_id,
    component_class: "prose",
    objective: section_id,
    slots: [],
    content_requirements: { requirement_ids: [section_id], topics, entities: [], questions: [] },
    allowed_fact_ids: FACTS.map((fact) => fact.fact_id),
    proof_requirements,
    acceptance_tests: [],
  });
  return {
    ...contactRoute([]),
    route_id: "/crm-transformation",
    path: "/crm-transformation",
    purpose: "Explain CRM Transformation.",
    sections: [
      section("crm-service-overview", [], [CRM_OVERVIEW_PROOF]),
      section("crm-process", [], [CRM_PROCESS_PROOF]),
      section("crm-faq-answers", [CRM_FAQ_TOPIC], []),
    ],
    forbidden_claims: CRM_FORBIDDEN,
  };
}

/** Copy that meets every word the three requirements demand and no forbidden claim. */
function crmCopy(): StructuredContentRoute {
  const prose = (section_id: string, text: string) => ({
    section_id,
    heading: `Quantum AI Partners ${section_id}`,
    blocks: [{ kind: "paragraph", text }],
  });
  return {
    route_id: "/crm-transformation",
    path: "/crm-transformation",
    metadata: {
      title: "CRM Transformation by Quantum AI Partners",
      description: "How Quantum AI Partners runs CRM Transformation.",
    },
    sections: [
      prose(
        "crm-service-overview",
        "A plain description of enrichment and relationship visualization, without overstatement: we claim nothing beyond what is deployed today, and the graph we show is a static picture, not interactive software.",
      ),
      prose(
        "crm-process",
        "A description of each transformation step in order, without shortcuts; we make no claim that a demo is live, and every step is reviewed by a person before it ships.",
      ),
      prose(
        "crm-faq-answers",
        "Questions come up about demos: Quantum AI Partners walks through the engagement in a call, and nothing about the service is offered live before scoping.",
      ),
    ],
    faqs: [],
    internal_links: [],
  } as unknown as StructuredContentRoute;
}

describe("c8-live-3 /crm-transformation: a requirement that prohibits a forbidden claim", () => {
  // LIVE-F-2 (CTO ruling A): not a contradiction to repair, but not
  // satisfiable by natural copy either: each names every word of a claim the
  // copy gate matches whole and regardless of negation. Dropped and recorded.
  it("is not sent to repair at the blueprint stage: it is dropped, naming the claim", () => {
    const resolution = resolveBlueprintRoute(crmBlueprintRoute(), FACTS);
    expect(resolution.unresolved).toEqual([]);
    expect(resolution.dropped.map((c) => [c.location, c.rule, c.conflicts_with])).toEqual([
      [
        "requirements[crm-service-overview].proof_needed[0]",
        "forbidden_claim_words",
        "deployed interactive graph",
      ],
      ["requirements[crm-process].proof_needed[0]", "forbidden_claim_words", "live demo"],
      ["requirements[crm-faq].required_topics[0]", "forbidden_claim_words", "live demo"],
    ]);
    expect(resolution.route.forbidden_claims).toEqual(CRM_FORBIDDEN);
  });

  it("is not a contradiction at the contract stage", () => {
    expect(contractRequirementConflicts(crmContractRoute())).toEqual([]);
  });

  it("is satisfiable: copy carrying every required word passes coverage and the forbidden-claim rule", () => {
    const contractRoute = crmContractRoute();
    const copy = crmCopy();
    const failures = checkRouteGrounding(copy, contractRoute).failures;
    expect(
      failures.filter((failure) => /forbidden claim|required (topic|entity)/.test(failure)),
    ).toEqual([]);
    expect([...unsatisfiedProofRequirements(copy, contractRoute)]).toEqual([]);
  });

  it("the forbidden-claim rule on copy is unchanged: copy that writes the claim still fails", () => {
    const copy = crmCopy();
    copy.sections[2].blocks = [
      { kind: "paragraph", text: "There is no live demo claim anywhere in this engagement." },
    ] as StructuredContentRoute["sections"][number]["blocks"];
    expect(checkRouteGrounding(copy, crmContractRoute()).failures).toContain(
      '/crm-transformation: contains forbidden claim "live demo"',
    );
  });

  it("the batch is accepted on its first reply, with no repair call", async () => {
    const { llm, batchCalls } = blueprintLlm(() => crmBlueprintRoute());
    const { artifact, evidence } = await createSEOContentBlueprintWithEvidence(
      firstPartyRequest(),
      { llm },
    );
    expect(batchCalls()).toBe(1);
    const dropped = (location: string, requirement: string, claim: string): string =>
      `REQUIREMENT_DROPPED: route "contact" ${location} requires "${requirement}", which names every word of a claim the route's forbidden-claim rule forbids in copy (matched whole, regardless of negation), so copy that covers it risks the claim ("${claim}"); a requirement no copy can satisfy is not a requirement`;
    expect(evidence.requirement_warnings).toEqual([
      dropped(
        "requirements[crm-service-overview].proof_needed[0]",
        CRM_OVERVIEW_PROOF,
        "deployed interactive graph",
      ),
      dropped("requirements[crm-process].proof_needed[0]", CRM_PROCESS_PROOF, "live demo"),
      dropped("requirements[crm-faq].required_topics[0]", CRM_FAQ_TOPIC, "live demo"),
    ]);
    const sealed = artifact.payload.routes[0];
    expect(sealed.requirements.map((r) => [...r.proof_needed, ...r.required_topics])).toEqual([
      [],
      [],
      [],
    ]);
    // The prohibition lives where it belongs: in the route's forbidden claims.
    expect(sealed.forbidden_claims).toEqual(CRM_FORBIDDEN);
  });

  it("a literal requirement that carries the claim is still a contradiction (#193 kept)", () => {
    const route = crmBlueprintRoute({
      targets: {
        primary_query: "crm transformation",
        supporting_queries: [],
        topics: [],
        entities: ["live demo"],
      },
    });
    route.requirements[0].required_entities = ["deployed interactive graph"];
    expect(
      blueprintRequirementConflicts(route, FACTS)
        .filter((c) => c.rule === "forbidden_claim")
        .map((c) => [c.location, c.conflicts_with]),
    ).toEqual([
      ["targets.entities[0]", "live demo"],
      ["requirements[crm-service-overview].required_entities[0]", "deployed interactive graph"],
    ]);
  });

  it("tells the model prohibitions belong in forbidden_claims, not in topics or proof", () => {
    const shape = JSON.stringify(batchOutputContract().route_shape);
    expect(shape).toContain("belongs in this route's forbidden_claims, not here");
  });
});

describe("each rule, judged by how the requirement's field is enforced", () => {
  it("forbidden_claim, topic: a one-word claim whose word the topic requires is forced", () => {
    // Contract stage: a hard contradiction (#194). Blueprint stage: dropped (LIVE-F-2).
    const contract = crmContractRoute();
    contract.forbidden_claims = ["guarantee"];
    contract.sections[2].content_requirements.topics = ["no guarantee language"];
    expect(contractRequirementConflicts(contract).map((c) => [c.location, c.rule])).toEqual([
      ["sections.crm-faq-answers.content_requirements.topics[0]", "forbidden_claim"],
    ]);
    const route = crmBlueprintRoute({ forbidden_claims: ["guarantee"] });
    route.requirements[2].required_topics = ["no guarantee language"];
    expect(resolveBlueprintRoute(route, FACTS).dropped.map((c) => [c.location, c.rule])).toEqual([
      ["requirements[crm-faq].required_topics[0]", "forbidden_claim_words"],
    ]);
  });

  it("forbidden_claim, proof with no significant word: matched as a phrase, so a claim in it is forced", () => {
    const route = crmContractRoute();
    route.forbidden_claims = ["3D"];
    route.sections[0].proof_requirements = ["no 3D"];
    expect(contractRequirementConflicts(route).map((c) => [c.location, c.conflicts_with])).toEqual([
      ["sections.crm-service-overview.proof_requirements[0]", "3D"],
    ]);
  });

  it("build_mechanics, topic: 'do not mention the lead endpoint' still demands the word, so it is dropped", () => {
    const route = crmBlueprintRoute();
    route.requirements[2].required_topics = ["do not mention the lead endpoint"];
    const resolution = resolveBlueprintRoute(route, FACTS);
    expect(
      resolution.dropped
        .filter((c) => c.rule === "build_mechanics")
        .map((c) => [c.location, c.conflicts_with]),
    ).toEqual([["requirements[crm-faq].required_topics[0]", "endpoint"]]);
    expect(resolution.unresolved).toEqual([]);
  });

  it("internal label: neither an entity nor a topic naming the section's own component is a contradiction", () => {
    // LIVE-F-4: INTERNAL_LABEL rejects a unit that IS the name; coverage takes
    // the name anywhere in prose, so no field is forced into such a unit.
    const asTopic = contactRoute([]);
    asTopic.sections[0].content_requirements.topics = ["Contact Availability"];
    expect(contractRequirementConflicts(asTopic)).toEqual([]);
    expect(contractRequirementConflicts(contactRoute(["Contact Availability"]))).toEqual([]);
  });
});

/* ── 2c. LIVE-F-2: audit findings A to D on #194 ─────────────────────────────── */

/** A blueprint route whose crm-faq requirement carries `topics` and whose overview carries `proof`. */
function crmWith(
  forbidden: string[],
  fields: { topics?: string[]; proof?: string[]; entities?: string[] },
): SEOContentBlueprintRoute {
  const route = crmBlueprintRoute({ forbidden_claims: forbidden });
  route.requirements[0].proof_needed = fields.proof ?? [];
  route.requirements[0].required_entities = fields.entities ?? [];
  route.requirements[1].proof_needed = [];
  route.requirements[2].required_topics = fields.topics ?? [];
  return route;
}

const droppedClaims = (resolution: ReturnType<typeof resolveBlueprintRoute>): string[][] =>
  resolution.dropped.map((c) => [c.location, c.rule, c.conflicts_with]);

describe("LIVE-F-2 A: a requirement naming every word of a forbidden claim is dropped, either sense", () => {
  it("drops a token-field requirement that positively demands a multi-word claim (audit item 3)", () => {
    const resolution = resolveBlueprintRoute(
      crmWith(["live demo"], {
        topics: ["live demo availability"],
        proof: ["live-demo walkthrough"],
      }),
      FACTS,
    );
    expect(resolution.unresolved).toEqual([]);
    expect(droppedClaims(resolution)).toEqual([
      ["requirements[crm-service-overview].proof_needed[0]", "forbidden_claim_words", "live demo"],
      ["requirements[crm-faq].required_topics[0]", "forbidden_claim_words", "live demo"],
    ]);
  });

  it("the natural sentence the dropped proof would ask for fails the unchanged copy gate", () => {
    const copy = crmCopy();
    copy.sections[1].blocks = [
      {
        kind: "paragraph",
        text: "A description of the transformation steps without claiming a live demo.",
      },
    ] as StructuredContentRoute["sections"][number]["blocks"];
    expect(checkRouteGrounding(copy, crmContractRoute()).failures).toContain(
      '/crm-transformation: contains forbidden claim "live demo"',
    );
  });

  it("keeps a requirement that names only some of a claim's words", () => {
    const resolution = resolveBlueprintRoute(
      crmWith(["deployed interactive graph"], { topics: ["interactive relationship graph"] }),
      FACTS,
    );
    expect(resolution.dropped).toEqual([]);
    expect(resolution.unresolved).toEqual([]);
  });

  it("a literal entity carrying the claim whole still goes to the one bounded repair (#193)", () => {
    const resolution = resolveBlueprintRoute(
      crmWith(["live demo"], { entities: ["live demo"] }),
      FACTS,
    );
    expect(resolution.dropped).toEqual([]);
    expect(resolution.unresolved.map((c) => [c.location, c.rule])).toEqual([
      ["requirements[crm-service-overview].required_entities[0]", "forbidden_claim"],
    ]);
  });
});

describe("LIVE-F-2 B: a one-word forbidden claim inside a longer descriptive topic", () => {
  it("drops 'free consultation offer' under the claim 'free': coverage obliges the word, the gate forbids it", () => {
    const resolution = resolveBlueprintRoute(
      crmWith(["free"], { topics: ["free consultation offer"] }),
      FACTS,
    );
    expect(resolution.unresolved).toEqual([]);
    expect(droppedClaims(resolution)).toEqual([
      ["requirements[crm-faq].required_topics[0]", "forbidden_claim_words", "free"],
    ]);
    // The writer is told to use "free" as written; the gate then fails it.
    const contract = crmContractRoute();
    contract.forbidden_claims = ["free"];
    const copy = crmCopy();
    copy.sections[2].blocks = [
      { kind: "paragraph", text: "Every engagement starts with a free consultation offer." },
    ] as StructuredContentRoute["sections"][number]["blocks"];
    expect(checkRouteGrounding(copy, contract).failures).toContain(
      '/crm-transformation: contains forbidden claim "free"',
    );
  });

  it("accepts a topic whose words do not include the claim's word ('freedom' is not 'free')", () => {
    const resolution = resolveBlueprintRoute(
      crmWith(["free"], { topics: ["freedom of choice"] }),
      FACTS,
    );
    expect(resolution.dropped).toEqual([]);
    expect(resolution.unresolved).toEqual([]);
  });
});

describe("LIVE-F-2 C: the blueprint checks the request's forbidden claims with the route's", () => {
  it("drops a requirement that names a request-only claim and carries the claim onto the route", async () => {
    const route = crmWith(["guaranteed ROI"], { topics: ["live demo availability"] });
    const { llm, batchCalls } = blueprintLlm(() => route);
    const { artifact, evidence } = await createSEOContentBlueprintWithEvidence(
      { ...firstPartyRequest(), seo_config: { forbidden_claims: ["live demo"] } },
      { llm },
    );
    expect(batchCalls()).toBe(1);
    expect(evidence.requirement_warnings).toHaveLength(1);
    expect(evidence.requirement_warnings?.[0]).toContain(
      'requirements[crm-faq].required_topics[0] requires "live demo availability"',
    );
    const sealed = artifact.payload.routes[0];
    expect(sealed.requirements[2].required_topics).toEqual([]);
    expect(sealed.forbidden_claims).toEqual(["guaranteed ROI", "live demo"]);
  });

  it("without the request's claims the same requirement is kept (the requester must send them)", () => {
    const route = crmWith(["guaranteed ROI"], { topics: ["live demo availability"] });
    expect(resolveBlueprintRoute(route, FACTS).dropped).toEqual([]);
    expect(resolveBlueprintRoute(route, FACTS, ["live demo"]).dropped).toHaveLength(1);
  });

  it("a snake_case guardrail id is matched by the copy gate only with its underscores, so its words never drop a requirement", () => {
    const route = crmWith([], { topics: ["guaranteed roi language"] });
    expect(resolveBlueprintRoute(route, FACTS, ["guaranteed_roi"]).dropped).toEqual([]);
    const contract = crmContractRoute();
    contract.forbidden_claims = ["guaranteed_roi"];
    const copy = crmCopy();
    copy.sections[2].blocks = [
      { kind: "paragraph", text: "There is no guaranteed ROI from any engagement." },
    ] as StructuredContentRoute["sections"][number]["blocks"];
    expect(
      checkRouteGrounding(copy, contract).failures.filter((f) => f.includes("forbidden claim")),
    ).toEqual([]);
  });
});

/* ── 3. Satisfiability over the recorded QAP requirements ───────────────────── */

interface QapReplayRequirements {
  provenance: { repository: string; revision: string };
  business_facts: VerifiedBusinessFact[];
  blueprint_routes: SEOContentBlueprintRoute[];
  contract_routes: Array<
    Pick<PageContentContractRoute, "route_id" | "path" | "purpose" | "forbidden_claims"> & {
      business_fact_ids: string[];
      sections: PageContentContractRoute["sections"];
    }
  >;
}

const QAP: QapReplayRequirements = JSON.parse(
  readFileSync(new URL("./fixtures/qap-replay-requirements.json", import.meta.url), "utf8"),
);

describe("recorded QAP replay requirements: every route is satisfiable", () => {
  const factsById = new Map(QAP.business_facts.map((fact) => [fact.fact_id, fact]));

  it("covers all five recorded routes", () => {
    expect(QAP.provenance).toMatchObject({ repository: "Quantum-L9/Website-Bot" });
    expect(QAP.blueprint_routes.map((route) => route.path)).toEqual([
      "/",
      "/crm-transformation",
      "/revops",
      "/how-it-works",
      "/contact",
    ]);
    expect(QAP.contract_routes).toHaveLength(5);
  });

  it.each(QAP.blueprint_routes.map((route) => [route.path, route] as const))(
    "blueprint %s: no requirement conflicts with a copy rule, even with no grounding facts",
    (_path, route) => {
      expect(blueprintRequirementConflicts(route, QAP.business_facts)).toEqual([]);
      expect(blueprintRequirementConflicts(route, [])).toEqual([]);
      expect(resolveBlueprintRoute(route, QAP.business_facts).route).toEqual(route);
    },
  );

  it.each(QAP.contract_routes.map((route) => [route.path, route] as const))(
    "contract %s: no requirement conflicts with a copy rule",
    (_path, recorded) => {
      const { business_fact_ids, ...rest } = recorded;
      const route = {
        ...rest,
        business_facts: business_fact_ids.map((id) => {
          const fact = factsById.get(id);
          if (!fact) throw new Error(`fixture fact ${id} missing`);
          return fact;
        }),
      } as unknown as PageContentContractRoute;
      expect(contractRequirementConflicts(route).map(describeRequirementConflict)).toEqual([]);
    },
  );
});

describe("LIVE-F-2 D: QAP page purposes that name a forbidden claim's words", () => {
  // A requirement taken from a page purpose the way c8-live-2 took "lead
  // endpoint": the two recorded purposes that name every word of a QAP claim
  // are dropped at acceptance, never sent to the writer.
  const purposeOf = (path: string): string => {
    const route = QAP.contract_routes.find((entry) => entry.path === path);
    if (!route) throw new Error(`fixture route ${path} missing`);
    return route.purpose;
  };

  it.each([
    ["/crm-transformation", "No live demo claim", "live demo"],
    [
      "/revops",
      "measuring actually closed deals; no guaranteed outcomes",
      "guaranteed closed deals or guaranteed ROI",
    ],
  ])("%s purpose sentence %j is dropped against %j", (path, sentence, claim) => {
    expect(purposeOf(path)).toContain(sentence);
    const resolution = resolveBlueprintRoute(
      crmWith([claim], { topics: [sentence] }),
      QAP.business_facts,
    );
    expect(resolution.dropped.map((c) => c.conflicts_with)).toEqual([claim]);
    expect(resolution.unresolved).toEqual([]);
  });
});

describe("SEO-Bot's other recorded contract fixture: every route is satisfiable", () => {
  it.each(THIN_FACTS_CONTRACT.map((route) => [route.path, route] as const))(
    "thin-facts plumbing %s: no requirement conflicts with a copy rule",
    (_path, route) => {
      expect(contractRequirementConflicts(route)).toEqual([]);
    },
  );
});

/* ── LIVE-F-9 (c9-live-7): a composed "entity" is a topic ─────────────────────
 * Live run c9-live-7 failed 422 CONTENT_REQUIREMENT_UNSATISFIED: /crm-transformation
 * "required entity \"security scope\" is not represented", identical before and
 * after its one repair. The blueprint model composed "security scope" from the
 * spec identifier transparent_security_scope (business_facts.trust_requirements);
 * the copy covered the idea with both words but not the literal phrase.
 */

const LIVE_7_COPY =
  "We describe product maturity honestly and scope security considerations per engagement, so your team knows exactly what is real and what is illustrative.";

describe("LIVE-F-9: an entity no verified fact names is covered as a topic", () => {
  const crmBlueprint = () =>
    QAP.blueprint_routes.find(
      (route) => route.path === "/crm-transformation",
    ) as SEOContentBlueprintRoute;

  it("'security scope' with the QAP facts is reclassified to the requirement's topics, not dropped", () => {
    const route = structuredClone(crmBlueprint());
    route.requirements[0].required_entities = [
      ...route.requirements[0].required_entities,
      "security scope",
    ];
    const { route: moved, reclassified } = reclassifyComposedEntities(route, QAP.business_facts);
    const id = route.requirements[0].requirement_id;
    expect(reclassified.map(describeReclassifiedEntity)).toEqual([
      `route "${route.route_id}" requirements[${id}].required_entities[${route.requirements[0].required_entities.length - 1}] "security scope" is not named in the verified facts (business name, services, offers, stages, products), so it is covered as a topic, by its words, in requirements[${id}].required_topics`,
    ]);
    expect(moved.requirements[0].required_entities).not.toContain("security scope");
    expect(moved.requirements[0].required_topics).toContain("security scope");
    // The identifier fact that inspired it names nothing a visitor reads.
    expect(
      QAP.business_facts.some((fact) =>
        JSON.stringify(fact.value).includes("transparent_security_scope"),
      ),
    ).toBe(true);
  });

  it("the live copy fails 'security scope' as a literal entity and satisfies it as a topic", () => {
    const asEntity = crmContractRoute();
    asEntity.sections[0].content_requirements.entities = ["security scope"];
    asEntity.sections[0].proof_requirements = [];
    const asTopic = crmContractRoute();
    asTopic.sections[0].content_requirements.topics = ["security scope"];
    asTopic.sections[0].proof_requirements = [];
    const copy = crmCopy();
    copy.sections[0].blocks = [
      { kind: "paragraph", text: LIVE_7_COPY },
    ] as StructuredContentRoute["sections"][number]["blocks"];
    const coverage = (route: PageContentContractRoute) =>
      checkRouteGrounding(copy, route).failures.filter((f) => /required (entity|topic)/.test(f));
    expect(coverage(asEntity)).toEqual([
      '/crm-transformation: required entity "security scope" is not represented',
    ]);
    expect(coverage(asTopic)).toEqual([]);
  });

  it.each(["CRM Transformation", "AI RevOps", "Close Deals"])(
    "%j is named in the QAP facts and stays a literal entity",
    (name) => {
      const route = structuredClone(crmBlueprint());
      route.requirements[0].required_entities = [name];
      const { route: kept, reclassified } = reclassifyComposedEntities(route, QAP.business_facts);
      expect(reclassified).toEqual([]);
      expect(kept.requirements[0].required_entities).toEqual([name]);
    },
  );

  it("'lead endpoint' is still caught: no fact names it, and as a topic the mechanics check drops it", () => {
    const route = blueprintRoute();
    const { route: moved } = reclassifyComposedEntities(route, FACTS);
    const resolution = resolveBlueprintRoute(moved, FACTS);
    expect(resolution.dropped.map((c) => [c.location, c.rule, c.conflicts_with])).toContainEqual([
      "requirements[contact-honesty].required_topics[2]",
      "build_mechanics",
      "endpoint",
    ]);
    expect(resolution.route.requirements[1].required_topics).not.toContain("lead endpoint");
  });

  it("every entity of the recorded QAP blueprint is named in its facts: nothing is reclassified", () => {
    for (const route of QAP.blueprint_routes) {
      expect(reclassifyComposedEntities(route, QAP.business_facts).reclassified).toEqual([]);
    }
  });
});

/* ── LIVE-F-11: audit of #203 ─────────────────────────────────────────────── */

describe("LIVE-F-11: reclassification hardening", () => {
  it("a target entity 'lead endpoint', reclassified to target topics, is still dropped there", () => {
    const route = blueprintRoute();
    const { route: moved } = reclassifyComposedEntities(route, FACTS);
    expect(moved.targets.topics).toContain("lead endpoint");
    const resolution = resolveBlueprintRoute(moved, FACTS);
    expect(resolution.dropped.map((c) => [c.location, c.rule, c.conflicts_with])).toContainEqual([
      "targets.topics[1]",
      "build_mechanics",
      "endpoint",
    ]);
    expect(resolution.route.targets.topics).not.toContain("lead endpoint");
    expect(resolution.route.targets.topics).toEqual(["engagement options"]);
  });

  it("a target topic naming every word of a forbidden claim is dropped too", () => {
    const route = blueprintRoute({
      targets: {
        primary_query: "contact quantum ai partners",
        supporting_queries: [],
        topics: ["live interactive 3D demo of a deployed customer graph"],
        entities: ["Quantum AI Partners"],
      },
    });
    const resolution = resolveBlueprintRoute(route, FACTS);
    expect(
      resolution.dropped.filter((c) => c.location.startsWith("targets.topics")).map((c) => c.rule),
    ).toEqual(["forbidden_claim_words"]);
    expect(resolution.route.targets.topics).toEqual([]);
  });

  it("'3D CRM' has no significant token, so it stays a literal entity, recorded as such", () => {
    const route = blueprintRoute();
    route.requirements[0].required_entities = ["Quantum AI Partners", "3D CRM"];
    const { route: kept, reclassified } = reclassifyComposedEntities(route, FACTS);
    expect(kept.requirements[0].required_entities).toEqual(["Quantum AI Partners", "3D CRM"]);
    expect(kept.requirements[0].required_topics).not.toContain("3D CRM");
    const entry = reclassified.find((e) => e.phrase === "3D CRM");
    expect(entry?.moved_to).toBeNull();
    expect(describeReclassifiedEntity(entry as NonNullable<typeof entry>)).toContain(
      "so it stays a literal entity",
    );
  });

  it("acceptance records '3D CRM' as REQUIREMENT_KEPT_LITERAL, not as covered by a topic", async () => {
    const route = blueprintRoute();
    route.requirements[0].required_entities = ["Quantum AI Partners", "3D CRM"];
    const { llm } = blueprintLlm(() => route);
    const { artifact, evidence } = await createSEOContentBlueprintWithEvidence(
      firstPartyRequest(),
      { llm },
    );
    expect(artifact.payload.routes[0].requirements[0].required_entities).toContain("3D CRM");
    const kept = (evidence.requirement_warnings ?? []).filter((w) => w.includes('"3D CRM"'));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^REQUIREMENT_KEPT_LITERAL: /);
  });
});

describe("AUD2-S4a: a one-word claim is forced only when the copy must write the claim word itself", () => {
  const withTopic = (claim: string, topic: string): PageContentContractRoute => {
    const route = crmContractRoute();
    route.forbidden_claims = [claim];
    route.sections = [
      {
        ...route.sections[2],
        content_requirements: { ...route.sections[2].content_requirements, topics: [topic] },
      },
    ];
    return route;
  };

  it('"guaranteed" vs topic "outcomes measured, not guaranteed" is not a conflict', () => {
    expect(
      contractRequirementConflicts(withTopic("guaranteed", "outcomes measured, not guaranteed")),
    ).toEqual([]);
  });

  it("and is satisfiable: copy saying 'guarantee' covers the topic and passes the claim gate", () => {
    const contractRoute = withTopic("guaranteed", "outcomes measured, not guaranteed");
    const copy = crmCopy();
    copy.sections = [
      {
        section_id: "crm-faq-answers",
        heading: "How outcomes are measured",
        blocks: [
          {
            kind: "paragraph",
            text: "Outcomes are measured against the deals your CRM records as won, and we never guarantee a win.",
          },
        ],
      },
    ] as StructuredContentRoute["sections"];
    const failures = checkRouteGrounding(copy, contractRoute).failures;
    expect(failures.filter((failure) => /forbidden claim|required topic/.test(failure))).toEqual(
      [],
    );
  });

  it("an uninflected claim word the topic requires is still a conflict", () => {
    expect(contractRequirementConflicts(withTopic("free", "free assessment"))).toHaveLength(1);
  });
});
