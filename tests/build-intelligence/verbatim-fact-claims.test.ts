/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 9 lane LIVE-F-3: a route forbidden claim that the client's own
 * verified fact states whole. The writer may restate a verified fact verbatim
 * (Campaign 8 D14), but the forbidden-claim gate matched the whole claim in
 * all copy, regardless of negation and with no exemption, so an honest
 * restatement ("... not a guaranteed result") failed. Rulings:
 *   1. blueprint acceptance records a warning naming route, claim and fact,
 *      and keeps the claim in force;
 *   2. the copy gate exempts a sentence that restates a verified fact
 *      verbatim (shared bot-interop spec-fact helper), and nothing else;
 *   3. the route purpose is builder guidance, never copy;
 *   4. the writer is told not to use a forbidden claim even in the negative.
 *
 * Fact values are verbatim from Website-Bot
 * inputs/quantum_ai_partners/domain_spec.normalized.yaml (business_facts).
 */

import {
  FIRST_PARTY_AUTHORITY_SCHEMA,
  type PageContentContractRoute,
  type SEOContentBlueprintRoute,
  type StructuredContentRoute,
  type VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import {
  checkRouteGrounding,
  routeRequirementChecklist,
} from "../../src/build-intelligence/claim-grounding.js";
import type { RouteValidationVerdict } from "../../src/build-intelligence/content-validator.js";
import {
  describeForbiddenClaimInFact,
  forbiddenClaimsInFacts,
} from "../../src/build-intelligence/requirement-satisfiability.js";
import type { ParsedContentValidationVerdict } from "../../src/build-intelligence/schema-guards.js";
import {
  buildSemanticJudgeReport,
  verifyJudgeFindings,
} from "../../src/build-intelligence/semantic-judge-report.js";
import { createSEOContentBlueprintWithEvidence } from "../../src/build-intelligence/seo-content-blueprint.js";
import {
  applyDeterministicRemediation,
  forbiddenClaimInstructions,
  renderRequirementChecklist,
} from "../../src/build-intelligence/structured-content.js";
import type { LlmService } from "../../src/services/llm.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/* ── The QAP facts and the claims they collide with ─────────────────────────── */

const SALES_PROMISE =
  "Help organizations find and act on opportunities within their existing CRM relationships, with deal-closing as the commercial goal, not a guaranteed result.";
const CRM_POLICY =
  "Customer CRM records remain with the customer's system of record; integration is scoped per engagement, not presented as a live website integration.";
const GRAPH_STATUS =
  "Any CRM-to-3D-graph website illustration is conceptual, not proof of a deployed interactive customer graph.";
const METRICS_STATUS =
  "No customer-specific percentage uplift, closed-deal results or references are verified for publication.";

const fact = (key: string, value: string): VerifiedBusinessFact => ({
  fact_id: `fact-${key}`,
  key,
  value,
  verified: true,
  source_refs: [`domain_spec:business_facts.${key}`],
});

const FACTS: VerifiedBusinessFact[] = [
  fact("business_name", "Quantum AI Partners"),
  fact("first_party_sales_promise", SALES_PROMISE),
  fact("existing_crm_policy", CRM_POLICY),
  fact("graph_illustration_status", GRAPH_STATUS),
  fact("public_metrics_status", METRICS_STATUS),
];

/** Each fact with the forbidden claim it states whole. */
const COLLISIONS: Array<[string, string, string]> = [
  ["fact-first_party_sales_promise", SALES_PROMISE, "guaranteed result"],
  ["fact-existing_crm_policy", CRM_POLICY, "live website integration"],
  ["fact-graph_illustration_status", GRAPH_STATUS, "deployed interactive customer graph"],
  ["fact-public_metrics_status", METRICS_STATUS, "percentage uplift"],
];

const CLAIMS = [
  "guaranteed result",
  "live demo",
  "percentage uplift",
  "live website integration",
  "deployed interactive customer graph",
];

const PURPOSE =
  "Explain why CRM rows alone hide business relationships; describe enrichment, evidence, an illustrative three-dimensional graph view and resulting account/opportunity clarity. No live demo claim.";

function contractRoute(): PageContentContractRoute {
  return {
    route_id: "/crm-transformation",
    path: "/crm-transformation",
    purpose: PURPOSE,
    search_context: {
      primary_intent: "service",
      secondary_intents: [],
      primary_query: "crm transformation",
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: FACTS,
    sections: [
      {
        section_id: "overview",
        component_class: "prose",
        objective: "overview",
        slots: [],
        content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
        allowed_fact_ids: FACTS.map((entry) => entry.fact_id),
        proof_requirements: [],
        acceptance_tests: [],
      },
    ],
    internal_link_requirements: [],
    forbidden_claims: CLAIMS,
    acceptance_tests: [],
  };
}

/** A route whose overview section is the given paragraphs. */
function copy(...paragraphs: string[]): StructuredContentRoute {
  return {
    route_id: "/crm-transformation",
    path: "/crm-transformation",
    metadata: {
      title: "CRM Transformation by Quantum AI Partners",
      description: "How Quantum AI Partners approaches CRM Transformation.",
    },
    sections: [
      {
        section_id: "overview",
        heading: "CRM Transformation",
        blocks: paragraphs.map((text) => ({ kind: "paragraph", text })),
      },
    ],
    faqs: [],
    internal_links: [],
  } as unknown as StructuredContentRoute;
}

const forbiddenFailures = (route: StructuredContentRoute): string[] =>
  checkRouteGrounding(route, contractRoute()).failures.filter((failure) =>
    failure.includes("forbidden claim"),
  );

/* ── Ruling 2: the copy gate ─────────────────────────────────────────────────── */

describe("ruling 2: a verified fact restated verbatim is not a forbidden-claim violation", () => {
  it.each(COLLISIONS)("%s restated verbatim passes the gate", (_id, value) => {
    expect(forbiddenFailures(copy("Quantum AI Partners scopes each engagement.", value))).toEqual(
      [],
    );
  });

  it("a verbatim fact sentence inside a longer paragraph still passes", () => {
    expect(
      forbiddenFailures(copy(`Every engagement is scoped first. ${SALES_PROMISE} We start small.`)),
    ).toEqual([]);
  });

  it.each([
    ["guaranteed result", "Every engagement delivers a guaranteed result."],
    ["live demo", "Book a live demo of the relationship graph."],
    ["percentage uplift", "Clients see a percentage uplift in closed deals."],
    ["live website integration", "We ship a live website integration with your CRM."],
  ])("the same phrase %j in a model-written sentence still fails", (claim, sentence) => {
    expect(forbiddenFailures(copy(SALES_PROMISE, sentence))).toEqual([
      `/crm-transformation: contains forbidden claim "${claim}"`,
    ]);
  });

  it.each([
    ["guaranteed result", "There is no guaranteed result."],
    ["live demo", "This is not a live demo."],
    ["percentage uplift", "We never promise a percentage uplift."],
    ["live website integration", "This is not a live website integration."],
  ])(
    "a negated model-written sentence with %j still fails (no negation parsing)",
    (claim, sentence) => {
      expect(forbiddenFailures(copy(sentence))).toEqual([
        `/crm-transformation: contains forbidden claim "${claim}"`,
      ]);
    },
  );

  it("a fact reworded, or extended by the model within the same sentence, is model-written and fails", () => {
    expect(
      forbiddenFailures(copy(SALES_PROMISE.replace("Help organizations", "We help organizations"))),
    ).toEqual(['/crm-transformation: contains forbidden claim "guaranteed result"']);
    expect(forbiddenFailures(copy(`${SALES_PROMISE.slice(0, -1)}, we promise.`))).toEqual([
      '/crm-transformation: contains forbidden claim "guaranteed result"',
    ]);
  });
});

describe("AUD2-S7e: one clause of a fact restated as its own sentence is the client's words", () => {
  it("the existing_crm_policy clause that names the forbidden claim passes", () => {
    expect(
      forbiddenFailures(
        copy("Integration is scoped per engagement, not presented as a live website integration."),
      ),
    ).toEqual([]);
  });

  it("a model sentence around the clause's claim still fails", () => {
    expect(forbiddenFailures(copy("This is not a live website integration."))).toEqual([
      '/crm-transformation: contains forbidden claim "live website integration"',
    ]);
  });
});

describe("ruling 2: deterministic remediation keeps a verbatim fact intact", () => {
  it("scrubs the claim from model-written copy and leaves the fact sentence word for word", () => {
    const route = copy(SALES_PROMISE, "Every engagement delivers a guaranteed result.");
    const verdict = {
      route_id: "/crm-transformation",
      contract_passed: false,
      seo_blueprint_passed: true,
      unsupported_claims: [],
      failed_requirements: ['/crm-transformation: contains forbidden claim "guaranteed result"'],
    } as unknown as RouteValidationVerdict;
    const remediated = applyDeterministicRemediation(route, verdict, contractRoute());
    const blocks = remediated.sections[0].blocks as Array<{ text: string }>;
    expect(blocks[0].text).toBe(SALES_PROMISE);
    expect(blocks[1].text.toLowerCase()).not.toContain("guaranteed result");
    expect(forbiddenFailures(remediated)).toEqual([]);
  });
});

/* ── Ruling 1: blueprint acceptance ──────────────────────────────────────────── */

function blueprintRoute(): SEOContentBlueprintRoute {
  return {
    route_id: "crm",
    path: "/crm-transformation",
    search_intent: { primary: "service", secondary: [], journey_stage: "commercial" },
    targets: {
      primary_query: "crm transformation",
      supporting_queries: [],
      topics: [],
      entities: ["Quantum AI Partners"],
    },
    requirements: [
      {
        requirement_id: "crm-overview",
        target_slots: ["service_overview"],
        placement: "FIRST_MATCH",
        required_topics: ["relationship intelligence"],
        required_entities: [],
        questions: [],
        proof_needed: [],
        required: true,
      },
    ],
    competitive_gaps: [],
    internal_links: [],
    aeo_geo: { answer_targets: [], schema_requirements: [] },
    metadata: { title_requirements: [], description_requirements: [] },
    forbidden_claims: CLAIMS,
    acceptance_tests: [],
  };
}

describe("ruling 1: a forbidden claim the client's own fact states", () => {
  it("is reported per route, claim and fact, and the claim is not removed", () => {
    const found = forbiddenClaimsInFacts(blueprintRoute(), FACTS);
    expect(found.map((entry) => [entry.claim, entry.fact_id])).toEqual([
      ["guaranteed result", "fact-first_party_sales_promise"],
      ["percentage uplift", "fact-public_metrics_status"],
      ["live website integration", "fact-existing_crm_policy"],
      ["deployed interactive customer graph", "fact-graph_illustration_status"],
    ]);
  });

  it("a claim found only in the route's purpose is not reported: the purpose is guidance", () => {
    expect(PURPOSE.toLowerCase()).toContain("live demo");
    expect(
      forbiddenClaimsInFacts(blueprintRoute(), FACTS).some((entry) => entry.claim === "live demo"),
    ).toBe(false);
  });

  it("acceptance records one warning each, with no repair call, and seals the claims unchanged", async () => {
    let batchCalls = 0;
    const llm = {
      strategizeJson: async (args: { userPrompt: string; validate: (v: unknown) => unknown }) => {
        const prompt = JSON.parse(args.userPrompt) as { task: string };
        if (prompt.task === "global_route_intent_plan") {
          return args.validate({
            routes: [
              {
                route_id: "crm",
                primary_query: "crm transformation",
                primary_intent: "service",
                journey_stage: "commercial",
              },
            ],
          });
        }
        batchCalls += 1;
        return args.validate({ routes: [blueprintRoute()] });
      },
    } as unknown as LlmService;
    const { artifact, evidence } = await createSEOContentBlueprintWithEvidence(
      {
        client_id: "qap",
        build_id: "live-f-3",
        first_party_authority: {
          schema: FIRST_PARTY_AUTHORITY_SCHEMA,
          market_research: "not_requested" as const,
          domain_spec_digest: "a".repeat(64),
          donor_count: 0 as const,
        },
        routes: [{ route_id: "crm", path: "/crm-transformation", purpose: PURPOSE }],
        business_facts: FACTS,
      },
      { llm },
    );
    expect(batchCalls).toBe(1);
    expect(evidence.requirement_warnings).toEqual(
      forbiddenClaimsInFacts(blueprintRoute(), FACTS).map(
        (entry) => `FORBIDDEN_CLAIM_IN_FACT: ${describeForbiddenClaimInFact(entry)}`,
      ),
    );
    expect(evidence.requirement_warnings?.[0]).toBe(
      'FORBIDDEN_CLAIM_IN_FACT: route "crm" forbids "guaranteed result", which verified fact "fact-first_party_sales_promise" states whole; the claim stays in force for model-written copy, and the writer may restate that fact verbatim',
    );
    expect(artifact.payload.routes[0].forbidden_claims).toEqual(CLAIMS);
  });
});

/* ── Rulings 3 and 4: the writer prompt ──────────────────────────────────────── */

describe("rulings 3 and 4: the writer is told what the gate enforces", () => {
  it("forbidden claims are never to be written even in the negative, except a verbatim fact", () => {
    const [instruction] = forbiddenClaimInstructions(CLAIMS);
    expect(instruction).toContain("not even in the negative");
    expect(instruction).toContain('"live demo"');
    expect(instruction).toContain("this page shows a conceptual illustration");
    expect(instruction).toContain("verified business fact quoted verbatim");
    const rendered = renderRequirementChecklist(routeRequirementChecklist(contractRoute()));
    expect(rendered.route_instructions).toContain(instruction);
  });

  it("no forbidden-claim instruction when the route has none", () => {
    expect(forbiddenClaimInstructions([])).toEqual([]);
  });
});

/* ── LIVE-F-5: audit hardenings on #196 ──────────────────────────────────────── */

/** The contract route with one more verified fact. */
function withFact(extra: VerifiedBusinessFact): PageContentContractRoute {
  const route = contractRoute();
  route.business_facts = [...FACTS, extra];
  return route;
}

/** A route whose overview has the given heading and paragraphs. */
function headed(heading: string, ...paragraphs: string[]): StructuredContentRoute {
  const route = copy(...paragraphs);
  (route.sections[0] as { heading: string }).heading = heading;
  return route;
}

describe("LIVE-F-5 (1): only a fact text longer than the claim exempts a sentence", () => {
  const bare = fact("demo_status", "Live demo");

  it("case E: a fact whose whole value is the claim does not exempt a heading 'Live demo'", () => {
    const failures = checkRouteGrounding(
      headed("Live demo", "Quantum AI Partners scopes each engagement."),
      withFact(bare),
    ).failures.filter((failure) => failure.includes("forbidden claim"));
    expect(failures).toEqual(['/crm-transformation: contains forbidden claim "live demo"']);
  });

  it("case F: nor a paragraph 'Live demo!'", () => {
    const failures = checkRouteGrounding(copy("Live demo!"), withFact(bare)).failures.filter(
      (failure) => failure.includes("forbidden claim"),
    );
    expect(failures).toEqual(['/crm-transformation: contains forbidden claim "live demo"']);
  });

  it("a fact longer than the claim it contains still exempts its verbatim restatement", () => {
    const longer = fact(
      "demo_policy",
      "A live demo is offered only after scoping, never on the public site.",
    );
    const failures = checkRouteGrounding(
      copy("Quantum AI Partners scopes each engagement.", String(longer.value)),
      withFact(longer),
    ).failures.filter((failure) => failure.includes("forbidden claim"));
    expect(failures).toEqual([]);
  });
});

describe("LIVE-F-5 (2): the remediation scrub rewrites model-written sentences only", () => {
  it("removes the claim from the model's sentence and keeps the fact sentence in the same field", () => {
    const route = copy(`${SALES_PROMISE} Every engagement delivers a guaranteed result.`);
    const verdict = {
      route_id: "/crm-transformation",
      contract_passed: false,
      seo_blueprint_passed: true,
      unsupported_claims: [],
      failed_requirements: ['/crm-transformation: contains forbidden claim "guaranteed result"'],
    } as unknown as RouteValidationVerdict;
    const remediated = applyDeterministicRemediation(route, verdict, contractRoute());
    const [paragraph] = remediated.sections[0].blocks as Array<{ text: string }>;
    expect(paragraph.text.startsWith(`${SALES_PROMISE} `)).toBe(true);
    const modelPart = paragraph.text.slice(SALES_PROMISE.length);
    expect(modelPart.toLowerCase()).not.toContain("guaranteed result");
    expect(forbiddenFailures(remediated)).toEqual([]);
  });

  it("a claim only inside the verbatim fact leaves the field untouched", () => {
    const route = copy(`${SALES_PROMISE} Every engagement is scoped first.`);
    const verdict = {
      route_id: "/crm-transformation",
      contract_passed: false,
      seo_blueprint_passed: true,
      unsupported_claims: [],
      failed_requirements: [],
    } as unknown as RouteValidationVerdict;
    const remediated = applyDeterministicRemediation(route, verdict, contractRoute());
    const [paragraph] = remediated.sections[0].blocks as Array<{ text: string }>;
    expect(paragraph.text).toBe(`${SALES_PROMISE} Every engagement is scoped first.`);
  });
});

/* ── LIVE-F-6: the advisory judge on a verbatim fact ─────────────────────────── */

/** A judge reply with one critical forbidden-claim finding quoting `span`. */
function judgeReply(span: string): ParsedContentValidationVerdict {
  return {
    contract_passed: false,
    seo_blueprint_passed: false,
    unsupported_claims: [],
    failed_requirements: [],
    findings: [
      {
        criterion: "forbidden_claim",
        section_id: "overview",
        quoted_span: span,
        requirement_id: null,
        observed: span,
        reason: "the copy mentions a guaranteed result, which the route forbids",
        severity: "critical",
        confidence: 0.9,
        suggested_direction: "content",
      },
    ],
    passes: [],
    not_assessed: [],
  } as unknown as ParsedContentValidationVerdict;
}

const judged = (route: StructuredContentRoute, enforcement: "advisory" | "blocking") => {
  const reply = judgeReply("guaranteed result");
  const verified = verifyJudgeFindings(reply, route, contractRoute(), enforcement);
  const report = buildSemanticJudgeReport({
    build_id: "live-f-6",
    route,
    contract_route: contractRoute(),
    contract_payload_digest: "a".repeat(64),
    enforcement,
    outcome: { status: "replied", reply },
    verified,
  });
  return { verified, report };
};

describe("LIVE-F-6: an advisory judge finding on a verbatim verified fact is a note", () => {
  it("advisory: the finding against the sales-promise fact restated verbatim is info, and the report does not fail", () => {
    const route = copy("Quantum AI Partners scopes each engagement.", SALES_PROMISE);
    expect(forbiddenFailures(route)).toEqual([]);
    const { verified, report } = judged(route, "advisory");
    expect(verified[0].finding.severity).toBe("info");
    expect(verified[0].finding.reason).toContain("verified fact restated verbatim; not a failure");
    expect(verified[0].blocks_in_blocking_mode).toBe(false);
    expect(report.verdict.overall).not.toBe("fail");
    expect(report.findings).toHaveLength(1);
  });

  it("advisory: the same finding against model-written copy keeps its severity", () => {
    const route = copy("Every engagement delivers a guaranteed result.");
    expect(forbiddenFailures(route)).toEqual([
      '/crm-transformation: contains forbidden claim "guaranteed result"',
    ]);
    const { verified, report } = judged(route, "advisory");
    expect(verified[0].finding.severity).toBe("critical");
    expect(report.verdict.overall).toBe("fail");
  });

  it("blocking: behaviour unchanged, the judge's severity stands even on the verbatim fact", () => {
    const route = copy("Quantum AI Partners scopes each engagement.", SALES_PROMISE);
    const { verified } = judged(route, "blocking");
    expect(verified[0].finding.severity).toBe("critical");
    expect(verified[0].blocks_in_blocking_mode).toBe(true);
  });
});
