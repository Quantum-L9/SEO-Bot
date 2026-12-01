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
import { checkRouteGrounding } from "../../src/build-intelligence/claim-grounding.js";
import { findContentFindings } from "../../src/build-intelligence/content-duplication.js";
import {
  blueprintRequirementConflicts,
  contractRequirementConflicts,
  describeRequirementConflict,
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

  it("names a forbidden-claim and an internal-label requirement the same way", () => {
    const conflicts = contractRequirementConflicts(
      contactRoute([
        "a live interactive 3D demo or a deployed customer graph",
        "Contact Availability",
      ]),
    );
    expect(conflicts.map((conflict) => [conflict.rule, conflict.conflicts_with])).toEqual([
      ["forbidden_claim", "a live interactive 3D demo or a deployed customer graph"],
      ["internal_label", "contact_availability"],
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

function firstPartyRequest() {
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
    business_facts: FACTS,
  };
}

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
    expect(evidence.requirement_warnings).toEqual([
      'REQUIREMENT_DROPPED: route "contact" targets.entities[1] requires "lead endpoint", which the build-mechanics copy rule (BUILD_MECHANICS_IN_COPY) forbids ("endpoint"); a requirement no copy can satisfy is not a requirement',
      'REQUIREMENT_DROPPED: route "contact" requirements[contact-honesty].required_entities[0] requires "lead endpoint", which the build-mechanics copy rule (BUILD_MECHANICS_IN_COPY) forbids ("endpoint"); a requirement no copy can satisfy is not a requirement',
      'REQUIREMENT_DROPPED: route "contact" requirements[contact-honesty].required_topics[1] requires "verified HTTPS lead endpoint", which the build-mechanics copy rule (BUILD_MECHANICS_IN_COPY) forbids ("endpoint"); a requirement no copy can satisfy is not a requirement',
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
    const { artifact } = await createSEOContentBlueprintWithEvidence(firstPartyRequest(), { llm });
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
    const error = await createSEOContentBlueprint(firstPartyRequest(), { llm }).catch(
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

describe("SEO-Bot's other recorded contract fixture: every route is satisfiable", () => {
  it.each(THIN_FACTS_CONTRACT.map((route) => [route.path, route] as const))(
    "thin-facts plumbing %s: no requirement conflicts with a copy rule",
    (_path, route) => {
      expect(contractRequirementConflicts(route)).toEqual([]);
    },
  );
});
