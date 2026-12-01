/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 8 lane LIVE-1: the three defects live run c8-live-1 (2026-12-01)
 * stopped on, reproduced from the quoted strings. Fake transports only.
 *
 *  1. Pass 1 rejected /crm-transformation because its four stage items repeat
 *     "/" verbatim; they are the spec's own stage definitions (D6a).
 *  2. Pass 2 accepted a model-written sentence on "/" and /crm-transformation
 *     that the rendered checker then failed as a cross-page duplicate: SEO-Bot
 *     did not compare subheadings, which render as paragraphs.
 *  3. Pass 2 sealed eyebrows equal to their sections' component names
 *     ("REVOPS ACTIVATION", "CLOSE DEALS", ...), which the rendered checker
 *     fails as internal-label-visible (D3a).
 */

import {
  type ArtifactRef,
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import {
  contentUnits,
  findContentFindings,
  findContentReport,
  requestSpecFacts,
  stripInternalLabelEyebrows,
} from "../../src/build-intelligence/content-duplication.js";
import { createStructuredContentPackageWithEvidence } from "../../src/build-intelligence/structured-content.js";
import { routePromptModel } from "./fixtures/route-prompt-model.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/* ── The live strings ───────────────────────────────────────────────────────── */

const STAGES = [
  "Connect: bring existing CRM and relevant enterprise records into a coherent analysis.",
  "Enrich & Transform: enrich records, infer evidence-supported relationships and visualize the connections through a dimensional relationship model.",
  "Activate RevOps: prioritize opportunities, present explainable next actions and preserve human approval before consequential outreach or execution.",
  "Close Deals: support opportunity progression, follow-through and measurement of actual outcomes; never guarantee a win.",
];
const REPEATED_SENTENCE =
  "Quantum AI Partners turns dormant CRM records into enriched, explorable revenue intelligence.";

/* ── Contract ───────────────────────────────────────────────────────────────── */

const dummyRef: ArtifactRef = {
  artifact_type: "website_build_blueprint",
  artifact_id: "x",
  payload_digest: "y",
};

const FACTS = [
  { key: "business_name", value: "Quantum AI Partners" },
  ...STAGES.map((value, index) => ({ key: `stage_${index + 1}`, value })),
].map((fact) => ({
  fact_id: `fact-${fact.key}`,
  key: fact.key,
  value: fact.value,
  verified: true as const,
  source_refs: [`domain_spec:business_facts.${fact.key}`],
}));

const ROUTES = [
  { route_id: "/", path: "/" },
  { route_id: "/crm-transformation", path: "/crm-transformation" },
];

/** Two prose sections, as the QAP spec names them on "/": the journey and its last stage. */
const SECTIONS: Array<[string, string]> = [
  ["spec-component-5", "revops_activation"],
  ["spec-component-6", "close_deals"],
];

function contractRoute(routeId: string, path: string): PageContentContractRoute {
  return {
    route_id: routeId,
    path,
    purpose: `QAP ${routeId}`,
    search_context: {
      primary_intent: "hire",
      secondary_intents: [],
      primary_query: `crm transformation ${routeId}`,
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: FACTS,
    sections: SECTIONS.map(([sectionId, component]) => ({
      section_id: sectionId,
      component_class: component,
      objective: component,
      slots: [],
      content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
      allowed_fact_ids: FACTS.map((fact) => fact.fact_id),
      proof_requirements: [],
      acceptance_tests: [],
    })),
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

function contract(): PageContentContractArtifact {
  const payload: PageContentContractV1 = {
    schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
    compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
    inputs: {
      website_build_blueprint: dummyRef,
      seo_content_blueprint: { ...dummyRef, artifact_type: "seo_content_blueprint" },
      business_facts_digest: "abc",
    },
    routes: ROUTES.map((route) => contractRoute(route.route_id, route.path)),
  };
  return sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: "qap",
    build_id: "c8-live-1",
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload,
  });
}

/* ── Routes ─────────────────────────────────────────────────────────────────── */

const OWN_PROSE: Readonly<Record<string, [string, string]>> = {
  "/": [
    "Revenue teams see which relationship deserves effort first, and why the evidence points there, before anyone reaches out.",
    "Each opportunity is followed through with a named owner, a next step and a measured result your leaders can review.",
  ],
  "/crm-transformation": [
    "The transformation starts from records you already own and keeps them in your system of record throughout the engagement.",
    "Connections between accounts and contacts are mapped so a seller can explore who already knows the buyer.",
  ],
};

interface Variant {
  /** Section eyebrows, by section id. */
  eyebrows?: Record<string, string>;
  /** The four stage definitions as a list in the first section. */
  stages?: boolean;
  /** A subheading on the first section. */
  subheading?: string;
}

function route(routeId: string, variant: Variant = {}): StructuredContentRoute {
  const prose = OWN_PROSE[routeId] as [string, string];
  return {
    route_id: routeId,
    path: routeId,
    metadata: { title: `Quantum AI Partners ${routeId}`, description: `CRM help for ${routeId}` },
    sections: SECTIONS.map(([sectionId], index) => ({
      section_id: sectionId,
      ...(variant.eyebrows?.[sectionId] ? { eyebrow: variant.eyebrows[sectionId] } : {}),
      heading: `${routeId} heading ${index}`,
      ...(index === 0 && variant.subheading ? { subheading: variant.subheading } : {}),
      blocks: [
        { kind: "paragraph" as const, text: prose[index] as string },
        ...(index === 0 && variant.stages ? [{ kind: "steps" as const, items: [...STAGES] }] : []),
      ],
    })),
    faqs: [],
    internal_links: [],
    schema_content_inputs: {},
  };
}

const home = contractRoute("/", "/");
const crm = contractRoute("/crm-transformation", "/crm-transformation");
/** The units of "/" as accepted before /crm-transformation is generated. */
const accepted = (variant: Variant) => contentUnits(route("/", variant), home);

/* ── Defect 1: the spec's stage definitions on two routes ───────────────────── */

describe("live c8-live-1 pass 1: spec-verbatim stage definitions repeat across routes", () => {
  it("accepts the four verbatim stage items on a second route", async () => {
    const earlier = accepted({ stages: true });
    const report = findContentReport(route("/crm-transformation", { stages: true }), crm, earlier);
    expect(report.findings).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it("still rejects them without the request's facts (the live failure)", async () => {
    const earlier = accepted({ stages: true });
    const findings = findContentFindings(
      route("/crm-transformation", { stages: true }),
      crm,
      earlier,
      requestSpecFacts([]),
    );
    expect(findings).toHaveLength(4);
    expect(findings[0]).toMatch(
      /^DUPLICATE_CONTENT: sections\.spec-component-5\.blocks\[1\]\.items\[0\] \(item\) repeats route "\/" sections\.spec-component-5\.blocks\[1\]\.items\[0\] \(100% 3-word-shingle similarity, limit 60%\)/,
    );
  });

  it("still rejects a reworded stage repeated exactly across routes", async () => {
    const reworded =
      "Connect: we bring your existing CRM records together into one coherent analysis for you.";
    const withReworded = (routeId: string): StructuredContentRoute => {
      const value = route(routeId);
      value.sections[0]?.blocks.push({ kind: "paragraph", text: reworded });
      return value;
    };
    const findings = findContentFindings(
      withReworded("/crm-transformation"),
      crm,
      contentUnits(withReworded("/"), home),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/^DUPLICATE_CONTENT: /);
  });

  it("never lists spec facts as earlier copy the model must not reuse", async () => {
    const { llm, calls } = routePromptModel(({ routeId }) => route(routeId, { stages: true }));
    const { evidence } = await createStructuredContentPackageWithEvidence(
      { client_id: "qap", build_id: "c8-live-1", page_content_contract: contract() },
      { llm, resume: false },
    );
    expect(evidence.repaired_route_ids).toEqual([]);
    const second = calls.find((call) => call.routeId === "/crm-transformation");
    expect(second?.doNotReuse.length).toBeGreaterThan(0);
    for (const stage of STAGES) expect(second?.doNotReuse).not.toContain(stage);
  });
});

/* ── Defect 2: a model sentence repeated across routes ──────────────────────── */

describe("live c8-live-1 pass 2: an exact cross-route repeat of model-written text fails in SEO-Bot", () => {
  it("rejects the repeated sentence as a subheading on both routes", async () => {
    const earlier = accepted({ subheading: REPEATED_SENTENCE });
    const findings = findContentFindings(
      route("/crm-transformation", { subheading: REPEATED_SENTENCE }),
      crm,
      earlier,
    );
    expect(findings).toEqual([
      expect.stringMatching(
        /^DUPLICATE_CONTENT: sections\.spec-component-5\.subheading \(subheading\) repeats route "\/" sections\.spec-component-5\.subheading \(100%/,
      ),
    ]);
  });

  it("rejects it as a subheading on one route and a paragraph on the other", async () => {
    const earlierRoute = route("/");
    earlierRoute.sections[1]?.blocks.push({ kind: "paragraph", text: REPEATED_SENTENCE });
    const findings = findContentFindings(
      route("/crm-transformation", { subheading: REPEATED_SENTENCE }),
      crm,
      contentUnits(earlierRoute, home),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('repeats route "/" sections.spec-component-6.blocks[1]');
  });

  it("repairs the repeat before the package is sealed", async () => {
    const { llm, calls } = routePromptModel(({ routeId, repair }) =>
      route(routeId, {
        subheading:
          routeId === "/" || !repair
            ? REPEATED_SENTENCE
            : "Your CRM records become a map of relationships a seller can explore.",
      }),
    );
    const { artifact, evidence } = await createStructuredContentPackageWithEvidence(
      { client_id: "qap", build_id: "c8-live-1", page_content_contract: contract() },
      { llm, resume: false },
    );
    expect(evidence.repaired_route_ids).toEqual(["/crm-transformation"]);
    const repairCall = calls.find((call) => call.repair);
    expect(repairCall?.evidence.some((line) => line.startsWith("DUPLICATE_CONTENT"))).toBe(true);
    const subheadings = artifact.payload.routes.map((value) => value.sections[0]?.subheading);
    expect(new Set(subheadings).size).toBe(2);
  });
});

/* ── Defect 3: component names written as eyebrows ──────────────────────────── */

const LIVE_EYEBROWS = {
  "spec-component-5": "RevOps Activation",
  "spec-component-6": "Close Deals",
};

describe("live c8-live-1 pass 2: an eyebrow equal to its component name never reaches the page", () => {
  it("is an internal-label finding when not stripped", () => {
    const findings = findContentFindings(route("/", { eyebrows: LIVE_EYEBROWS }), home, []);
    expect(findings).toEqual([
      expect.stringMatching(/^INTERNAL_LABEL: sections\.spec-component-5\.eyebrow \(eyebrow\)/),
      expect.stringMatching(/^INTERNAL_LABEL: sections\.spec-component-6\.eyebrow \(eyebrow\)/),
    ]);
  });

  it("is dropped by the strip; an authored eyebrow is kept", () => {
    const value = route("/", {
      eyebrows: {
        "spec-component-5": "REVOPS ACTIVATION",
        "spec-component-6": "Measured outcomes",
      },
    });
    expect(stripInternalLabelEyebrows(value, home)).toEqual(["sections.spec-component-5.eyebrow"]);
    expect(value.sections[0]?.eyebrow).toBeUndefined();
    expect(value.sections[1]?.eyebrow).toBe("Measured outcomes");
    expect(findContentFindings(value, home, [])).toEqual([]);
  });

  it("flags short body copy that reads as the component name", () => {
    const value = route("/");
    value.sections[1]?.blocks.push({ kind: "paragraph", text: "Close deals." });
    expect(findContentFindings(value, home, [])).toEqual([
      expect.stringMatching(
        /^INTERNAL_LABEL: sections\.spec-component-6\.blocks\[1\] \(paragraph\)/,
      ),
    ]);
  });

  it("is stripped before sealing, with no repair spent; an authored eyebrow is sealed", async () => {
    const { llm, calls } = routePromptModel(({ routeId }) =>
      route(routeId, {
        eyebrows:
          routeId === "/"
            ? LIVE_EYEBROWS
            : { "spec-component-5": "Governed Actions", "spec-component-6": "Deal outcomes" },
      }),
    );
    const { artifact, evidence } = await createStructuredContentPackageWithEvidence(
      { client_id: "qap", build_id: "c8-live-1", page_content_contract: contract() },
      { llm, resume: false },
    );
    expect(evidence.repaired_route_ids).toEqual([]);
    expect(calls.filter((call) => call.repair)).toEqual([]);
    const eyebrows = artifact.payload.routes.map((value) =>
      value.sections.map((section) => section.eyebrow),
    );
    expect(eyebrows).toEqual([
      [undefined, undefined],
      ["Governed Actions", "Deal outcomes"],
    ]);
  });

  it("tells the producer never to write the component name as an eyebrow", async () => {
    const { llm, calls } = routePromptModel(({ routeId }) => route(routeId));
    await createStructuredContentPackageWithEvidence(
      { client_id: "qap", build_id: "c8-live-1", page_content_contract: contract() },
      { llm, resume: false },
    );
    const prompt = JSON.stringify(calls[0]?.prompt);
    expect(prompt).toContain("An eyebrow is optional");
    expect(prompt).toContain("must never be reworded");
  });
});
