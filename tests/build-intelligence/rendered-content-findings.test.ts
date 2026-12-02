/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * LIVE-F-14 (audit AUD2-D3): Website-Bot's rendered checker failed copy this
 * producer had already accepted (run-on title-case subheadings, control labels
 * as copy, a business-name heading, a thin page), where no repair could act.
 * The same predicates now run here, inside the one bounded repair. Fake
 * transports only.
 */

import {
  type ArtifactRef,
  CONTENT_RULES_VERSION,
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  type PageContentQualityRules,
  RENDERED_CROSS_CLIENT_LITERALS,
  routeQualityRules,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
  sectionQualityRules,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import {
  findContentFindings,
  findContentReport,
  shingleSimilarity,
} from "../../src/build-intelligence/content-duplication.js";
import {
  renderedContentReport,
  renderedRuleInputsFor,
} from "../../src/build-intelligence/rendered-content-findings.js";
import { createStructuredContentPackageWithEvidence } from "../../src/build-intelligence/structured-content.js";
import { routePromptModel } from "./fixtures/route-prompt-model.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const NAME = "Quantum AI Partners";
const FACTS = [
  {
    fact_id: "f-name",
    key: "business_name",
    value: NAME,
    verified: true as const,
    source_refs: ["spec"],
  },
];

const dummyRef: ArtifactRef = {
  artifact_type: "website_build_blueprint",
  artifact_id: "x",
  payload_digest: "y",
};

function contractRoute(): PageContentContractRoute {
  return {
    route_id: "home",
    path: "/",
    purpose: "QAP home",
    search_context: {
      primary_intent: "hire",
      secondary_intents: [],
      primary_query: "crm consulting",
      supporting_queries: [],
      topics: ["crm transformation"],
      entities: ["revenue operations"],
    },
    metadata_requirements: { title: ["name the service"], description: ["<160 chars"] },
    business_facts: FACTS,
    sections: ["hero", "process"].map((sectionId) => ({
      section_id: sectionId,
      component_class: sectionId,
      objective: `explain ${sectionId}`,
      slots: ["service_overview" as const],
      content_requirements: {
        requirement_ids: [`home-${sectionId}`],
        topics: ["crm transformation"],
        entities: ["revenue operations"],
        questions: [],
      },
      allowed_fact_ids: ["f-name"],
      proof_requirements: [],
      acceptance_tests: [],
    })),
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

function contract(qualityRules?: PageContentQualityRules): PageContentContractArtifact {
  const payload: PageContentContractV1 = {
    schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
    compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
    inputs: {
      website_build_blueprint: dummyRef,
      seo_content_blueprint: { ...dummyRef, artifact_type: "seo_content_blueprint" },
      business_facts_digest: "abc",
    },
    routes: [contractRoute()],
    ...(qualityRules ? { quality_rules: qualityRules } : {}),
  };
  return sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: "qap",
    build_id: "qap-build",
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload,
  });
}

const HERO =
  "Quantum AI Partners turns a stalled CRM into revenue operations your sales leaders trust, through crm transformation delivered as remote-first consulting.";
const PROCESS =
  "We begin with a diagnostic of your current CRM, so the crm transformation plan targets the revenue operations gaps that cost deals now.";

type Defect = "run-on-subheading" | "run-on-cta" | "labels-as-copy" | "name-heading";

function route(defects: readonly Defect[] = []): StructuredContentRoute {
  return {
    route_id: "home",
    path: "/",
    metadata: { title: "CRM transformation for revenue teams", description: "CRM help" },
    sections: [
      {
        section_id: "hero",
        heading: NAME,
        ...(defects.includes("run-on-subheading")
          ? { subheading: "Audit Map Enrich Prioritize Act Measure" }
          : {}),
        blocks: [{ kind: "paragraph" as const, text: HERO }],
        cta: {
          label: defects.includes("run-on-cta")
            ? "Book Your Free CRM Revenue Strategy Call"
            : "Book a strategy call",
          action: "/contact",
        },
      },
      {
        section_id: "process",
        heading: defects.includes("name-heading") ? NAME : "How the work runs",
        blocks: [
          { kind: "paragraph" as const, text: PROCESS },
          ...(defects.includes("labels-as-copy")
            ? [{ kind: "paragraph" as const, text: "Book a strategy call. See how it works." }]
            : []),
        ],
      },
    ],
    faqs: [],
    internal_links: [{ target_route_id: "how-it-works", anchor_text: "See how it works" }],
    schema_content_inputs: {},
  };
}

const codes = (findings: readonly string[]) => findings.map((finding) => finding.split(":")[0]);
const nonFloorCodes = (findings: readonly string[]) =>
  codes(findings).filter((code) => code !== "WORD_FLOOR");

function qualityRules(input: {
  nav?: string[];
  primaryCta?: { label: string; action_keys: string[]; destination_route?: string };
  sections?: ReturnType<typeof sectionQualityRules>[];
}): PageContentQualityRules {
  return {
    rules_version: CONTENT_RULES_VERSION,
    primary_navigation_labels: input.nav ?? [],
    ...(input.primaryCta ? { primary_cta: input.primaryCta } : {}),
    routes: [
      routeQualityRules({
        route_id: "home",
        path: "/",
        sections: input.sections ?? [],
      }),
    ],
  };
}

describe("rendered content rules, judged before the route is accepted", () => {
  it("passes clean copy, the hero heading that is the business name included", () => {
    expect(findContentFindings(route(), contractRoute(), [])).toEqual([]);
  });

  it("flags a run-on title-case subheading (it renders as a paragraph)", () => {
    const findings = findContentFindings(route(["run-on-subheading"]), contractRoute(), []);
    expect(codes(findings)).toEqual(["RUN_ON_TEXT"]);
    expect(findings[0]).toContain("sections.hero.subheading (subheading)");
  });

  it("flags a seven-word title-case CTA label the 8-word limit lets through (F3)", () => {
    const findings = findContentFindings(route(["run-on-cta"]), contractRoute(), []);
    expect(codes(findings)).toEqual(["RUN_ON_TEXT"]);
    expect(findings[0]).toContain("sections.hero.cta.label (cta_label)");
  });

  it("flags a paragraph made of the page's own link and button labels", () => {
    const findings = findContentFindings(route(["labels-as-copy"]), contractRoute(), []);
    expect(codes(findings)).toEqual(["CONTROLS_AS_COPY"]);
    expect(findings[0]).toContain("made of 2 of the page's link and button labels");
  });

  it("feeds the contract's resolved navigation labels into production findings", () => {
    const withNav = route();
    withNav.sections[1]?.blocks.push({
      kind: "paragraph",
      text: "Revenue Systems Pricing Contact",
    });
    const report = renderedContentReport(
      withNav,
      contractRoute(),
      renderedRuleInputsFor(
        contract(qualityRules({ nav: ["Revenue Systems", "Pricing", "Contact"] })).payload,
        "home",
      ),
    );
    expect(nonFloorCodes(report.findings)).toEqual(["CONTROLS_AS_COPY"]);
  });

  it("does not judge an eyebrow as paragraph prose when its renderer presents it as a label", () => {
    const withEyebrow = route();
    withEyebrow.sections[0]!.eyebrow = "Audit Map Enrich Prioritize Act Measure";
    const report = renderedContentReport(
      withEyebrow,
      contractRoute(),
      renderedRuleInputsFor(
        contract(
          qualityRules({
            sections: [
              sectionQualityRules({
                section_id: "hero",
                renderer: "hero",
                eyebrow_presentation: { with_heading: "label", without_heading: "hidden" },
              }),
            ],
          }),
        ).payload,
        "home",
      ),
    );
    expect(nonFloorCodes(report.findings)).toEqual([]);
  });

  it("judges an eyebrow used as the heading fallback as a heading, not a paragraph", () => {
    const withEyebrowHeading = route();
    withEyebrowHeading.sections[1]!.heading = undefined;
    withEyebrowHeading.sections[1]!.eyebrow = NAME;
    const report = renderedContentReport(
      withEyebrowHeading,
      contractRoute(),
      renderedRuleInputsFor(
        contract(
          qualityRules({
            sections: [
              sectionQualityRules({
                section_id: "process",
                renderer: "prose",
                eyebrow_presentation: {
                  with_heading: "label",
                  without_heading: "heading",
                },
              }),
            ],
          }),
        ).payload,
        "home",
      ),
    );
    expect(nonFloorCodes(report.findings)).toEqual(["BUSINESS_NAME_HEADING"]);
    expect(report.findings[0]).toContain("sections.process.heading");
  });

  it("does not judge a generated CTA label the assembler replaces with the operator's primary CTA", () => {
    const report = renderedContentReport(
      route(["run-on-cta"]),
      contractRoute(),
      renderedRuleInputsFor(
        contract(
          qualityRules({
            primaryCta: {
              label: "Get AI Here",
              action_keys: ["contact"],
            },
          }),
        ).payload,
        "home",
      ),
    );
    expect(nonFloorCodes(report.findings)).toEqual([]);
  });

  it("does not judge a route-form CTA the assembler resolves to the primary destination", () => {
    const withFragment = route(["run-on-cta"]);
    const hero = withFragment.sections[0];
    if (!hero) throw new Error("fixture hero section missing");
    hero.cta = {
      label: "Book Your Free CRM Revenue Strategy Call",
      action: "/contact#quote",
    };
    const report = renderedContentReport(
      withFragment,
      contractRoute(),
      renderedRuleInputsFor(
        contract(
          qualityRules({
            primaryCta: {
              label: "Get AI Here",
              action_keys: ["get_ai_here"],
              destination_route: "/contact",
            },
          }),
        ).payload,
        "home",
      ),
    );
    expect(nonFloorCodes(report.findings)).toEqual([]);
  });

  it("flags a non-hero section heading that is only the business name (D1)", () => {
    const findings = findContentFindings(route(["name-heading"]), contractRoute(), []);
    expect(codes(findings)).toEqual(["BUSINESS_NAME_HEADING"]);
    expect(findings[0]).toContain("sections.process.heading");
  });

  it("holds the route to its rendered word floor: fail below 80%, warn below the floor", () => {
    const thin = renderedContentReport(route(), contractRoute(), {
      mainTextWordFloor: 300,
      routeClass: "home",
    });
    expect(codes(thin.findings)).toEqual(["WORD_FLOOR"]);
    expect(thin.findings[0]).toContain("a home page to 300 words");
    const near = renderedContentReport(route(), contractRoute(), { mainTextWordFloor: 60 });
    expect(near.findings).toEqual([]);
    const count = Number(/has (\d+) rendered words/.exec(thin.findings[0] ?? "")?.[1]);
    const warn = renderedContentReport(route(), contractRoute(), {
      mainTextWordFloor: count + 1,
    });
    expect(warn.findings).toEqual([]);
    expect(codes(warn.warnings)).toEqual(["WORD_FLOOR"]);
  });

  it("flags another client's literal anywhere the route renders it", () => {
    const [literal] = RENDERED_CROSS_CLIENT_LITERALS;
    const leaked = route();
    leaked.metadata.title = `CRM help from ${literal as string}`;
    expect(codes(findContentFindings(leaked, contractRoute(), []))).toEqual([
      "CROSS_CLIENT_LITERAL",
    ]);
  });

  it("flags an empty FAQ answer", () => {
    const empty = route();
    empty.faqs = [{ question: "How long does it take?", answer: "  " }];
    expect(codes(findContentFindings(empty, contractRoute(), []))).toEqual(["EMPTY_FAQ_ANSWER"]);
  });
});

describe("residual no-repeat gaps the audit named", () => {
  it("compares two subheadings on one page with each other (both render as paragraphs)", () => {
    const twice = route();
    const sub = "Every account in your CRM is mapped to the deals it can still close this quarter.";
    (twice.sections[0] as { subheading?: string }).subheading = sub;
    (twice.sections[1] as { subheading?: string }).subheading = sub;
    const findings = findContentReport(twice, contractRoute(), []).findings;
    expect(codes(findings)).toEqual(["DUPLICATE_CONTENT"]);
    expect(findings[0]).toContain("sections.process.subheading (subheading) repeats");
  });

  it("keeps an apostrophe inside its word, as the rendered checker does", () => {
    // Split at the apostrophe, these two score as different shingles; kept
    // whole, they are the same text.
    const a = "Our client's revenue team reviews every forecast before the quarter closes.";
    const b = "Our client’s revenue team reviews every forecast before the quarter closes.";
    expect(shingleSimilarity(a, b)).toBe(1);
    const split = "Our client s revenue team reviews every forecast before the quarter closes.";
    expect(shingleSimilarity(a, split) as number).toBeLessThan(1);
  });
});

describe("rendered content findings go to the one bounded repair", () => {
  function model(stubborn: boolean) {
    return routePromptModel(({ repair, evidence }) => {
      const told = evidence.some((line) => line.startsWith("RUN_ON_TEXT"));
      return route(repair && told && !stubborn ? [] : ["run-on-subheading"]);
    });
  }

  it("a run-on subheading is repaired on attempt two", async () => {
    const { llm, calls } = model(false);
    const { artifact, evidence } = await createStructuredContentPackageWithEvidence(
      { client_id: "qap", build_id: "qap-build", page_content_contract: contract() },
      { llm, resume: false },
    );
    expect(calls.map((call) => call.repair)).toEqual([false, true]);
    expect(evidence.route_results[0]).toMatchObject({ generation_calls: 2, repair_attempts: 1 });
    expect(artifact.payload.routes[0]?.sections[0]?.subheading).toBeUndefined();
  });

  it("a finding the repair does not fix fails the route; there is no second repair", async () => {
    const { llm, calls } = model(true);
    await expect(
      createStructuredContentPackageWithEvidence(
        { client_id: "qap", build_id: "qap-build", page_content_contract: contract() },
        { llm, resume: false },
      ),
    ).rejects.toThrow();
    expect(calls.map((call) => call.repair)).toEqual([false, true]);
  });
});
