/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * WB-2b B5: the structured-content prompt states the rendered-site rules the
 * page-content contract carries for the route (quality_rules), so the model
 * writing the prose is told what Website-Bot's rendered checker will enforce.
 * The producer runs for real; the model is a stub that records the prompt it
 * receives and stops. No live call.
 */

import {
  type ArtifactRef,
  CONTENT_RULES_VERSION,
  CONVERGED_NO_REPEAT_RULE,
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  PRODUCER_PRESENTATION_LIMITS,
  RENDERED_INTERNAL_LABELS,
  RENDERED_MAIN_TEXT_WORD_FLOORS,
  routeClassForPath,
  routeQualityRules,
  sealIntelligenceArtifact,
  sectionQualityRules,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import type { BuildIntelligenceLlm } from "../../src/build-intelligence/deepseek-llm.js";
import { renderedSiteRulesPrompt } from "../../src/build-intelligence/rendered-site-rules-prompt.js";
import {
  createStructuredContentPackageWithEvidence,
  routeRequirementsDigest,
} from "../../src/build-intelligence/structured-content.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const dummyRef: ArtifactRef = {
  artifact_type: "website_build_blueprint",
  artifact_id: "x",
  payload_digest: "y",
};

/** QAP's five routes with the renderer each section resolves to. */
const QAP_ROUTES = [
  { route_id: "/", path: "/", sections: { hero: "Hero", faq: "faq", final_cta: "final_cta" } },
  { route_id: "/crm-transformation", path: "/crm-transformation", sections: { hero: "Hero" } },
  { route_id: "/revops", path: "/revops", sections: { hero: "Hero" } },
  { route_id: "/how-it-works", path: "/how-it-works", sections: { hero: "Hero" } },
  { route_id: "/contact", path: "/contact", sections: { hero: "Hero", form: "contact_form" } },
] as const;

function contractRoute(spec: (typeof QAP_ROUTES)[number]): PageContentContractRoute {
  return {
    route_id: spec.route_id,
    path: spec.path,
    purpose: `QAP ${spec.route_id}`,
    search_context: {
      primary_intent: "hire",
      secondary_intents: [],
      primary_query: `crm consulting ${spec.route_id}`,
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: [],
    sections: Object.keys(spec.sections).map((sectionId) => ({
      section_id: sectionId,
      component_class: sectionId,
      objective: `explain ${sectionId}`,
      slots: ["service_overview"],
      content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
      allowed_fact_ids: [],
      proof_requirements: [],
      acceptance_tests: [],
    })),
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

function qapContract(withRules: boolean): PageContentContractArtifact {
  const payload: PageContentContractV1 = {
    schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
    compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
    inputs: {
      website_build_blueprint: dummyRef,
      seo_content_blueprint: { ...dummyRef, artifact_type: "seo_content_blueprint" },
      business_facts_digest: "abc",
    },
    routes: QAP_ROUTES.map(contractRoute),
    ...(withRules
      ? {
          quality_rules: {
            rules_version: CONTENT_RULES_VERSION,
            routes: QAP_ROUTES.map((spec) =>
              routeQualityRules({
                route_id: spec.route_id,
                path: spec.path,
                sections: Object.entries(spec.sections).map(([sectionId, renderer]) =>
                  sectionQualityRules({ section_id: sectionId, renderer }),
                ),
              }),
            ),
          },
        }
      : {}),
  };
  return sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: "qap",
    build_id: "qap-build",
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload,
  });
}

const STOP = "prompt captured";

/** The first structured-content generation prompt the producer sends. */
async function firstGenerationPrompt(contract: PageContentContractArtifact): Promise<string> {
  const prompts: string[] = [];
  const llm: BuildIntelligenceLlm = {
    async strategizeJson() {
      throw new Error("not used");
    },
    async executePolicyJson(operation, args) {
      if (operation === "STRUCTURED_CONTENT_GENERATION") prompts.push(args.userPrompt);
      throw new Error(STOP);
    },
  };
  await expect(
    createStructuredContentPackageWithEvidence(
      { client_id: "qap", build_id: "qap-build", page_content_contract: contract },
      { llm },
    ),
  ).rejects.toThrow();
  const [prompt] = prompts;
  if (!prompt) throw new Error("no generation prompt was sent");
  return prompt;
}

describe("structured-content prompt — rendered-site rules from the contract", () => {
  it("names the QAP home route's word floor and the no-repeat rule with its scope", async () => {
    const prompt = JSON.parse(await firstGenerationPrompt(qapContract(true))) as {
      contract_route: { route_id: string };
      rendered_site_rules?: { rules_version: string; route: string[] };
    };
    expect(prompt.contract_route.route_id).toBe("/");
    const rules = prompt.rendered_site_rules;
    expect(rules?.rules_version).toBe(CONTENT_RULES_VERSION);
    const text = rules?.route.join("\n") ?? "";
    const floor = RENDERED_MAIN_TEXT_WORD_FLOORS[routeClassForPath("/")];
    expect(text).toContain(`This route is a home page`);
    expect(text).toContain(`at least ${floor} words`);
    expect(text).toContain(
      `passage of ${CONVERGED_NO_REPEAT_RULE.exact_across_pages.min_words} or more words that already appears word for word on another route`,
    );
    expect(text).toContain("Within this route");
    expect(text).toContain(`${CONVERGED_NO_REPEAT_RULE.near_within_page.jaccard_at_least}`);
    expect(text).toContain(
      `anchor text: at most ${PRODUCER_PRESENTATION_LIMITS.anchor_text} words`,
    );
    for (const label of RENDERED_INTERNAL_LABELS) expect(text).toContain(JSON.stringify(label));
  });

  it("states each QAP route's own floor, and how FAQ and functional sections render", () => {
    const contract = qapContract(true).payload;
    for (const spec of QAP_ROUTES) {
      const rules = renderedSiteRulesPrompt(contract, spec.route_id);
      const floor = RENDERED_MAIN_TEXT_WORD_FLOORS[routeClassForPath(spec.path)];
      expect(rules?.route[0]).toContain(`at least ${floor} words`);
    }
    const home = renderedSiteRulesPrompt(contract, "/");
    expect(Object.keys(home?.sections ?? {}).sort()).toEqual(["faq", "final_cta"]);
    expect(home?.sections.faq?.[0]).toContain("FAQ component");
    const contact = renderedSiteRulesPrompt(contract, "/contact");
    expect(contact?.route[0]).toContain("utility page");
    expect(contact?.sections.form?.[0]).toContain('functional "contact_form" component');
  });

  it("leaves the prompt unchanged when the contract carries no quality_rules", async () => {
    const prompt = JSON.parse(await firstGenerationPrompt(qapContract(false))) as Record<
      string,
      unknown
    >;
    expect(prompt).not.toHaveProperty("rendered_site_rules");
    expect(renderedSiteRulesPrompt(qapContract(false).payload, "/")).toBeUndefined();
  });

  it("a route's resume requirements digest covers its rendered-site rules", () => {
    const withRules = qapContract(true).payload;
    const withoutRules = qapContract(false).payload;
    const home = withRules.routes[0];
    if (!home) throw new Error("expected the home route");
    // A route prompted with the rules can never resume a record written
    // without them, and the reverse.
    expect(routeRequirementsDigest(home, withRules)).not.toBe(
      routeRequirementsDigest(home, withoutRules),
    );
    // Deterministic for the same inputs.
    expect(routeRequirementsDigest(home, withRules)).toBe(
      routeRequirementsDigest(home, qapContract(true).payload),
    );
  });
});
