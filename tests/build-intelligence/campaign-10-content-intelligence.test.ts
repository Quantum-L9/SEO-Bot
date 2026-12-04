/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 10 content intelligence acceptance (docs/campaign-10/CONTENT_INTELLIGENCE_SPEC.md):
 *
 *   F-008  required FAQs are substantive and carry provenance; a missing FAQ
 *          fails before publication; "provider unavailable" never reads as
 *          observed questions.
 *   F-009  different wording is not different information: a paraphrase of
 *          the home page on a service route fails, a distinct explanation
 *          with shared brand facts passes, a verbatim FAQ answer on two
 *          routes fails.
 *   Intent one primary information need per route; overlapping topics are
 *          summarized and linked, not repeated (5-route fixture).
 *
 * Two dissimilar clients, neither from any live build: a national B2B payroll
 * advisory and a local plumber. Recorded fixtures and fake transports only.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactRef,
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  refForArtifact,
  type SEOContentBlueprintArtifact,
  type SEOContentBlueprintV1,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
  type VerifiedBusinessFact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  contentUnits,
  findContentReport,
  shingleSimilarity,
} from "../../src/build-intelligence/content-duplication.js";
import { informationNeedKey } from "../../src/build-intelligence/seo-content-blueprint.js";
import {
  ContentRequirementUnsatisfiedError,
  createStructuredContentPackageWithEvidence,
} from "../../src/build-intelligence/structured-content.js";
import {
  faqProvenance,
  QuestionEvidenceInvalidError,
  questionEvidenceFromBlueprint,
} from "../../src/build-intelligence/structured-content-faq.js";
import { fakeDeepSeekLlm, isGenerationRequest, PASSING_VERDICT } from "./fixtures/fake-deepseek.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/* ── Fixtures ─────────────────────────────────────────────────────────────── */

const fact = (id: string, key: string, value: string): VerifiedBusinessFact => ({
  fact_id: id,
  key,
  value,
  verified: true,
  source_refs: ["spec"],
});

/** National B2B services: payroll compliance advisory, remote, every state. */
const PAYROLL_FACTS = [
  fact("p-name", "company_name", "Northbeam Payroll Advisory"),
  fact("p-model", "delivery_model", "remote payroll compliance advisory for employers nationwide"),
];

/** Local service: a plumber serving two towns. */
const PLUMBER_FACTS = [
  fact("l-name", "company_name", "Cedar Hollow Plumbing"),
  fact("l-area", "service_area", "Cedar Hollow and Millbrook"),
  fact("l-phone", "phone", "555-0142"),
];

const readJson = (name: string): unknown =>
  JSON.parse(
    readFileSync(join(process.cwd(), "tests/fixtures/campaign-10", name), "utf8"),
  ) as unknown;
/** Recorded F-005 question evidence: the bot-interop 1.8.0 fields of a blueprint. */
const OBSERVED_FIELDS = readJson("blueprint-question-evidence.observed.json");
const UNAVAILABLE_FIELDS = readJson("blueprint-question-evidence.provider-unavailable.json");
const asBlueprint = (fields: unknown) => fields as SEOContentBlueprintV1;
const OBSERVED = questionEvidenceFromBlueprint(asBlueprint(OBSERVED_FIELDS));
const UNAVAILABLE = questionEvidenceFromBlueprint(asBlueprint(UNAVAILABLE_FIELDS));

interface SectionSpec {
  id: string;
  component?: string;
  questions?: string[];
}

function contractRoute(
  routeId: string,
  facts: VerifiedBusinessFact[],
  sections: SectionSpec[],
  primaryQuery = `${routeId} services`,
): PageContentContractRoute {
  return {
    route_id: routeId,
    path: routeId === "home" ? "/" : `/${routeId}`,
    purpose: `explain ${routeId}`,
    search_context: {
      primary_intent: "commercial",
      secondary_intents: [],
      primary_query: primaryQuery,
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: facts,
    sections: sections.map((section) => ({
      section_id: section.id,
      component_class: section.component ?? "prose",
      objective: `explain ${section.id}`,
      slots: section.component === "faq" ? ["faq"] : ["service_overview"],
      content_requirements: {
        requirement_ids: [],
        topics: [],
        entities: [],
        questions: section.questions ?? [],
      },
      allowed_fact_ids: facts.map((entry) => entry.fact_id),
      proof_requirements: [],
      acceptance_tests: [],
    })),
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

type Faq = StructuredContentRoute["faqs"][number];

function route(
  routeId: string,
  paragraphs: Record<string, string[]>,
  faqs: Faq[] = [],
  links: string[] = [],
): StructuredContentRoute {
  return {
    route_id: routeId,
    path: routeId === "home" ? "/" : `/${routeId}`,
    metadata: { title: routeId, description: `About ${routeId}` },
    sections: Object.entries(paragraphs).map(([sectionId, texts]) => ({
      section_id: sectionId,
      heading: `About ${sectionId}`,
      blocks: texts.map((text) => ({ kind: "paragraph" as const, text })),
    })),
    faqs,
    internal_links: links.map((target) => ({ target_route_id: target, anchor_text: target })),
    schema_content_inputs: { faq: faqs.length > 0 },
  };
}

const PROSE = [{ id: "story" }];
const PROSE_AND_FAQ = [{ id: "story" }, { id: "faq", component: "faq" }];

/* ── F-009: different wording is not different information ─────────────────── */

const HOME_PLUMBING =
  "Our plumbers clear clogged kitchen drains, repair leaking water heaters and replace corroded " +
  "supply pipes, so every household gets reliable hot water and free-flowing sinks.";
/** The home paragraph said again on a service route: reordered, reworded, same information. */
const PARAPHRASED_PLUMBING =
  "Leaking water heaters get repaired, clogged kitchen drains get cleared, and corroded supply " +
  "pipes get replaced by our plumbers, giving each household free-flowing sinks and dependable hot water.";
/** A service route that explains something the home page does not, with the shared brand facts. */
const DISTINCT_DRAINS =
  "Cedar Hollow Plumbing feeds a camera into the line to find where roots or grease block it, " +
  "then hydro-jets the pipe walls clean instead of punching one hole through the obstruction.";
const SHARED_CONTACT = "Call Cedar Hollow Plumbing at 555-0142 in Cedar Hollow and Millbrook.";

describe("F-009 semantic duplication (local service fixture)", () => {
  const homeContract = contractRoute("home", PLUMBER_FACTS, PROSE);
  const drainsContract = contractRoute("drain-cleaning", PLUMBER_FACTS, PROSE);
  const home = route("home", { story: [HOME_PLUMBING, SHARED_CONTACT] });
  const accepted = contentUnits(home, homeContract);

  it("the paraphrase is below the shingle limit: wording alone would let it through", () => {
    expect(shingleSimilarity(PARAPHRASED_PLUMBING, HOME_PLUMBING)).toBeLessThan(0.6);
  });

  it("FAILS a known-bad paraphrase of the home page on a service route", () => {
    const report = findContentReport(
      route("drain-cleaning", { story: [PARAPHRASED_PLUMBING, SHARED_CONTACT] }),
      drainsContract,
      accepted,
    );
    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^DUPLICATE_CONTENT: sections\.story\.blocks\[0\] \(paragraph\) restates route "home" .* in different words/,
        ),
      ]),
    );
  });

  it("PASSES a known-good distinct explanation that shares the brand facts", () => {
    const report = findContentReport(
      route("drain-cleaning", { story: [DISTINCT_DRAINS, SHARED_CONTACT] }),
      drainsContract,
      accepted,
    );
    expect(report.findings).toEqual([]);
    expect(report.warnings).toEqual([]);
  });
});

describe("F-009 FAQ answers repeated verbatim across routes (national B2B fixture)", () => {
  const ANSWER =
    "We register the employer with each state tax agency, set up withholding accounts and " +
    "file the first quarterly returns on your behalf.";
  const OTHER =
    "We compare each employee's work and home addresses every pay period and withhold for the " +
    "state the law assigns.";
  const faqs = (answer: string): Faq[] => [
    { question: "Do you register us in new states?", answer },
    { question: "How do you choose the withholding state?", answer: OTHER },
  ];
  const homeContract = contractRoute("home", PAYROLL_FACTS, PROSE_AND_FAQ);
  const serviceContract = contractRoute("multi-state-payroll", PAYROLL_FACTS, PROSE_AND_FAQ);
  const home = route(
    "home",
    { story: ["Northbeam Payroll Advisory keeps employers compliant with payroll law."] },
    faqs(ANSWER),
  );

  it("FAILS the same FAQ answer on a second route", () => {
    const report = findContentReport(
      route(
        "multi-state-payroll",
        { story: ["Multi-state employers get one calendar of every filing deadline."] },
        faqs(ANSWER),
      ),
      serviceContract,
      contentUnits(home, homeContract),
    );
    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^DUPLICATE_CONTENT: faqs\[0\]\.answer \(faq_answer\) repeats route "home" faqs\[0\]\.answer/,
        ),
      ]),
    );
    expect(report.warnings).toEqual([]);
  });
});

/* ── One primary information need; summarize and link, never repeat ────────── */

describe("one primary information need per route (5-route national B2B fixture)", () => {
  const ROUTES = [
    { id: "home", query: "payroll compliance advisory" },
    { id: "multi-state-payroll", query: "multi-state payroll compliance" },
    { id: "garnishment-processing", query: "wage garnishment processing" },
    { id: "year-end-filing", query: "year-end W-2 filing" },
    { id: "contact", query: "contact payroll advisor" },
  ];
  const MULTI_STATE =
    "When staff work in several states, each state expects its own withholding account, its own " +
    "unemployment registration and its own quarterly return, and reciprocity agreements decide " +
    "which state taxes a commuter's wages.";
  /** The multi-state topic said again in full, in other words, on the garnishment route. */
  const MULTI_STATE_AGAIN =
    "Reciprocity agreements decide which state taxes a commuter's wages, and staff working across " +
    "several states mean a separate withholding account, unemployment registration and quarterly " +
    "return for each state.";
  /** A short summary of that topic, as the overlap rule asks: one sentence and a link. */
  const MULTI_STATE_SUMMARY =
    "Staff in several states each need a state withholding account, unemployment registration and reciprocity review.";
  const GARNISHMENT =
    "Each garnishment order names a creditor, a percentage cap and a remittance address, and the " +
    "order of priority between child support, tax levies and creditor debts decides what is " +
    "deducted first.";
  const contracts = ROUTES.map((entry) =>
    contractRoute(entry.id, PAYROLL_FACTS, PROSE, entry.query),
  );
  const multiState = route("multi-state-payroll", { story: [MULTI_STATE] });
  const accepted = contentUnits(multiState, contracts[1]);
  const garnishment = (paragraphs: string[], links: string[] = []) =>
    findContentReport(
      route("garnishment-processing", { story: paragraphs }, [], links),
      contracts[2] as PageContentContractRoute,
      accepted,
    );

  it("the five routes carry five distinct primary information needs", () => {
    expect(new Set(ROUTES.map((entry) => informationNeedKey(entry.query))).size).toBe(5);
  });

  it("a reworded primary query is the same information need", () => {
    expect(informationNeedKey("compliance of multi-state payrolls")).toBe(
      informationNeedKey("multi-state payroll compliance"),
    );
  });

  it("an overlapping topic summarized in one sentence and linked passes", () => {
    const report = garnishment([GARNISHMENT, MULTI_STATE_SUMMARY], ["multi-state-payroll"]);
    expect(report.findings).toEqual([]);
  });

  it("the same summary without the link fails: summarize AND link", () => {
    const report = garnishment([GARNISHMENT, MULTI_STATE_SUMMARY]);
    expect(report.findings.join("\n")).toMatch(
      /^DUPLICATE_CONTENT: sections\.story\.blocks\[1\] \(paragraph\) summarizes route "multi-state-payroll" .* without linking to it/m,
    );
  });

  it("the overlapping topic repeated in full fails, with or without a link", () => {
    for (const links of [[], ["multi-state-payroll"]]) {
      const report = garnishment([GARNISHMENT, MULTI_STATE_AGAIN], links);
      expect(report.findings.join("\n")).toMatch(
        /^DUPLICATE_CONTENT: sections\.story\.blocks\[1\] \(paragraph\) restates route "multi-state-payroll"/m,
      );
    }
  });
});

/* ── F-008: FAQ coverage and provenance ─────────────────────────────────────── */

describe("F-008 FAQ coverage in the structured-content gate", () => {
  const contract = contractRoute("home", PAYROLL_FACTS, PROSE_AND_FAQ);
  const story = {
    story: [
      "Northbeam Payroll Advisory reviews how you pay people in every state where they work.",
    ],
  };

  it("fails a route whose FAQ section has no FAQs (never a silent empty section)", () => {
    const report = findContentReport(route("home", story, []), contract, []);
    expect(report.findings).toContain('home: section "faq" has no substantive content');
  });

  it("fails token answers and a single pair", () => {
    const report = findContentReport(
      route("home", story, [{ question: "Do you file taxes?", answer: "Yes." }]),
      contract,
      [],
    );
    expect(report.findings).toContain('home: section "faq" has no substantive content');
  });

  it("passes two substantive pairs (local service fixture)", () => {
    const local = contractRoute("water-heaters", PLUMBER_FACTS, PROSE_AND_FAQ);
    const report = findContentReport(
      route(
        "water-heaters",
        {
          story: [
            "A tank that rumbles or leaves rusty water usually has sediment baked onto the burner plate.",
          ],
        },
        [
          {
            question: "Should I repair or replace my water heater?",
            answer:
              "A leaking tank body cannot be repaired, while a failed thermostat or anode rod usually can be replaced on the visit.",
          },
          {
            question: "How long does a replacement visit take?",
            answer:
              "Most swaps of a like-for-like tank are finished in one visit, including draining the old tank and hauling it away.",
          },
        ],
      ),
      local,
      [],
    );
    expect(report.findings).toEqual([]);
  });
});

describe("F-008 FAQ provenance (F-005 evidence on the blueprint)", () => {
  const faqRoute = route("home", {}, [
    {
      question: "How do you handle payroll tax registration in a new state?",
      answer: "x",
    },
    { question: "Can you review our current payroll setup?", answer: "x" },
    { question: "Can you run payroll for contractors?", answer: "x" },
  ]);

  it("labels an item built from an observed question observed, with query, source and capture time", () => {
    expect(faqProvenance(faqRoute, OBSERVED).items).toEqual([
      {
        index: 0,
        question: "How do you handle payroll tax registration in a new state?",
        provenance: {
          kind: "observed",
          question_id: "q-paa-1",
          observation_kind: "people_also_ask",
          query: "multi-state payroll tax registration",
          source: "dataforseo",
          captured_at: "2026-11-20T14:05:00Z",
        },
      },
      {
        index: 1,
        question: "Can you review our current payroll setup?",
        provenance: { kind: "inferred", basis: "blueprint_question", evidence_status: "observed" },
      },
      {
        index: 2,
        question: "Can you run payroll for contractors?",
        provenance: { kind: "inferred", basis: "writer_opportunity", evidence_status: "observed" },
      },
    ]);
  });

  it("provider_unavailable never yields an observed item, even for the same question text", () => {
    expect(UNAVAILABLE.status).toBe("provider_unavailable");
    const items = faqProvenance(faqRoute, UNAVAILABLE).items;
    expect(items.map((item) => item.provenance.kind)).toEqual(["inferred", "inferred", "inferred"]);
    expect(items[0]?.provenance).toEqual({
      kind: "inferred",
      basis: "blueprint_question",
      evidence_status: "provider_unavailable",
    });
  });

  it("a blueprint without the 1.8.0 fields reads as not supplied: everything inferred", () => {
    const evidence = questionEvidenceFromBlueprint(
      asBlueprint({ routes: [{ route_id: "home", requirements: [{ questions: [] }] }] }),
    );
    expect(evidence.status).toBe("not_supplied");
    expect(
      faqProvenance(faqRoute, evidence).items.every((item) => item.provenance.kind === "inferred"),
    ).toBe(true);
  });

  it("refuses evidence that would pass an unobserved question off as observed", () => {
    const observedItem = ((
      OBSERVED_FIELDS as {
        routes: Array<{ requirements: Array<{ observed_questions: unknown[] }> }>;
      }
    ).routes[0]?.requirements[0]?.observed_questions ?? [])[0];
    const withStatus = (status: unknown, observed: unknown[]) =>
      asBlueprint({
        question_evidence_status: status,
        routes: [
          { route_id: "home", requirements: [{ questions: [], observed_questions: observed }] },
        ],
      });
    const bad = [
      withStatus("none_observed", [observedItem]),
      withStatus(undefined, [observedItem]),
      withStatus("observed", []),
      withStatus("observed", [{ ...(observedItem as object), source: "llm" }]),
      withStatus("observed", [{ ...(observedItem as object), captured_at: "yesterday" }]),
      withStatus("maybe", []),
    ];
    for (const blueprint of bad) {
      expect(() => questionEvidenceFromBlueprint(blueprint)).toThrow(QuestionEvidenceInvalidError);
    }
  });

  it("provider_unavailable with questions the succeeding queries returned: kept as observed, route marked partial", () => {
    const observedItem = (
      OBSERVED_FIELDS as {
        routes: Array<{ requirements: Array<{ observed_questions: unknown[] }> }>;
      }
    ).routes[0]?.requirements[0]?.observed_questions[0];
    const evidence = questionEvidenceFromBlueprint(
      asBlueprint({
        question_evidence_status: "provider_unavailable",
        routes: [
          {
            route_id: "home",
            requirements: [
              {
                questions: ["Can you review our current payroll setup?"],
                observed_questions: [observedItem],
              },
            ],
          },
        ],
      }),
    );
    // Partial, never upgraded.
    expect(evidence.status).toBe("provider_unavailable");
    const provenance = faqProvenance(faqRoute, evidence);
    expect(provenance.evidence_partial).toBe(true);
    expect(provenance.items.map((item) => item.provenance)).toEqual([
      // Read from a succeeding query: keeps its observed provenance.
      {
        kind: "observed",
        question_id: "q-paa-1",
        observation_kind: "people_also_ask",
        query: "multi-state payroll tax registration",
        source: "dataforseo",
        captured_at: "2026-11-20T14:05:00Z",
      },
      // An inferred blueprint question is never relabelled observed.
      { kind: "inferred", basis: "blueprint_question", evidence_status: "provider_unavailable" },
      // Nothing is synthesized for what no query returned.
      { kind: "inferred", basis: "writer_opportunity", evidence_status: "provider_unavailable" },
    ]);
  });

  it("complete evidence is not marked partial", () => {
    expect(faqProvenance(faqRoute, OBSERVED).evidence_partial).toBe(false);
  });
});

/* ── F-008 end to end: fails before publication; provenance in evidence ─────── */

describe("F-008 end to end on a fake DeepSeek transport", () => {
  let ledgerDir: string;
  beforeEach(() => {
    ledgerDir = mkdtempSync(join(tmpdir(), "campaign-10-faq-"));
  });
  afterEach(() => {
    rmSync(ledgerDir, { recursive: true, force: true });
  });

  const dummyRef: ArtifactRef = {
    artifact_type: "website_build_blueprint",
    artifact_id: "x",
    payload_digest: "y",
  };
  const homeContract = contractRoute("home", PAYROLL_FACTS, PROSE_AND_FAQ);

  /** A sealed blueprint carrying the recorded 1.8.0 question-evidence fields. */
  function blueprint(fields: unknown): SEOContentBlueprintArtifact {
    return sealIntelligenceArtifact({
      artifact_type: "seo_content_blueprint",
      client_id: "northbeam",
      build_id: "build-1",
      producer: { repo: "SEO-Bot", version: "2.0.0" },
      payload: {
        schema: WEBSITE_INTELLIGENCE_SCHEMAS.seoContentBlueprint,
        batch_size: 4,
        batch_count: 1,
        ...(fields as object),
      } as unknown as SEOContentBlueprintV1,
    });
  }

  function contract(blueprintRef?: ArtifactRef): PageContentContractArtifact {
    const payload: PageContentContractV1 = {
      schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
      compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
      inputs: {
        website_build_blueprint: dummyRef,
        seo_content_blueprint: blueprintRef ?? {
          ...dummyRef,
          artifact_type: "seo_content_blueprint",
        },
        business_facts_digest: "abc",
      },
      routes: [homeContract],
    };
    return sealIntelligenceArtifact({
      artifact_type: "page_content_contract",
      client_id: "northbeam",
      build_id: "build-1",
      producer: { repo: "Website-Bot", version: "1.0.0" },
      payload,
    });
  }

  const story = {
    story: [
      "Northbeam Payroll Advisory reviews how you pay people in every state where they work.",
    ],
    faq: ["Answers to what employers ask before they hire in another state."],
  };
  const GOOD_FAQS: Faq[] = [
    {
      question: "How do you handle payroll tax registration in a new state?",
      answer:
        "We open the withholding and unemployment accounts the state requires before the first paycheck is issued there.",
    },
    {
      question: "Can you review our current payroll setup?",
      answer:
        "Yes. We compare where each employee works with the accounts you hold and list every gap we find.",
    },
  ];

  function run(faqs: Faq[], evidenceFields?: unknown) {
    const seo = evidenceFields === undefined ? undefined : blueprint(evidenceFields);
    const prompts: string[] = [];
    const { llm } = fakeDeepSeekLlm((request) => {
      if (!isGenerationRequest(request)) return PASSING_VERDICT;
      prompts.push(request.user);
      return route("home", story, faqs);
    }, ledgerDir);
    return {
      prompts,
      result: createStructuredContentPackageWithEvidence(
        {
          client_id: "northbeam",
          build_id: "build-1",
          page_content_contract: contract(seo ? refForArtifact(seo) : undefined),
          ...(seo ? { seo_content_blueprint: seo } : {}),
        },
        { llm, resume: false },
      ),
    };
  }

  it("a route that keeps its FAQ empty after the one repair fails typed, before sealing", async () => {
    const error = await run([]).result.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ContentRequirementUnsatisfiedError);
    expect((error as ContentRequirementUnsatisfiedError).failedRequirements).toContain(
      'home: section "faq" has no substantive content',
    );
  });

  it("seals substantive FAQs and reports each item's provenance beside the package", async () => {
    const { prompts, result } = run(GOOD_FAQS, OBSERVED_FIELDS);
    const { evidence } = await result;
    expect(evidence.question_evidence_status).toBe("observed");
    expect(evidence.faq_provenance?.[0]?.items.map((item) => item.provenance.kind)).toEqual([
      "observed",
      "inferred",
    ]);
    // The observed questions reach the writer for this route.
    expect(prompts[0]).toContain("observed_buyer_questions");
    expect(prompts[0]).toContain("What happens when an employee moves to another state mid-year?");
  });

  it("a partial provider outage does not stop the site: generation continues, read questions stay observed, route partial", async () => {
    // Recorded shape: the query that succeeded returned one question; another
    // query failed, so the blueprint status is provider_unavailable.
    const partialFields = {
      question_evidence_status: "provider_unavailable",
      routes: [
        {
          route_id: "home",
          requirements: [
            {
              questions: ["Can you review our current payroll setup?"],
              observed_questions: [
                (
                  OBSERVED_FIELDS as {
                    routes: Array<{ requirements: Array<{ observed_questions: unknown[] }> }>;
                  }
                ).routes[0]?.requirements[0]?.observed_questions[0],
              ],
            },
          ],
        },
      ],
    };
    const { prompts, result } = run(GOOD_FAQS, partialFields);
    const { artifact, evidence } = await result;
    expect(artifact.payload.routes).toHaveLength(1);
    expect(evidence.question_evidence_status).toBe("provider_unavailable");
    expect(evidence.faq_provenance?.[0]?.evidence_partial).toBe(true);
    expect(evidence.faq_provenance?.[0]?.items.map((item) => item.provenance.kind)).toEqual([
      "observed",
      "inferred",
    ]);
    // The genuinely observed question reaches the writer.
    expect(prompts[0]).toContain("How do you handle payroll tax registration in a new state?");
  });

  it("under provider_unavailable every FAQ is inferred and no observed questions are prompted", async () => {
    const { prompts, result } = run(GOOD_FAQS, UNAVAILABLE_FIELDS);
    const { evidence } = await result;
    expect(evidence.question_evidence_status).toBe("provider_unavailable");
    expect(
      evidence.faq_provenance?.[0]?.items.every((item) => item.provenance.kind === "inferred"),
    ).toBe(true);
    expect(prompts[0]).not.toContain("observed_buyer_questions");
  });
});
