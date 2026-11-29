/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 8, SB-2a item 5: on a first-party build (no competitive
 * landscape) `competitive_gaps must be []` is checked inside the batch
 * validator, so the batch's one bounded repair applies to it, and the shape
 * the model is shown renders that array empty instead of a one-element
 * example. Entries are rejected, never stripped.
 */

import {
  FIRST_PARTY_AUTHORITY_SCHEMA,
  type SEOContentBlueprintRoute,
} from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import {
  batchOutputContract,
  FIRST_PARTY_COMPETITIVE_GAPS_HINT,
} from "../../src/build-intelligence/seo-blueprint-output-contract.js";
import { createSEOContentBlueprint } from "../../src/build-intelligence/seo-content-blueprint.js";
import type { LlmService } from "../../src/services/llm.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const FIRST_PARTY = {
  schema: FIRST_PARTY_AUTHORITY_SCHEMA,
  market_research: "not_requested" as const,
  domain_spec_digest: "cd".repeat(32),
  donor_count: 0 as const,
};

const NO_DATAFORSEO = {
  async getPageContent(): Promise<never> {
    throw new Error("DataForSEO must not be called on a first-party build");
  },
};

function blueprintRoute(
  gaps: SEOContentBlueprintRoute["competitive_gaps"],
): SEOContentBlueprintRoute {
  return {
    route_id: "home",
    path: "/",
    search_intent: { primary: "hire a plumber", secondary: [], journey_stage: "commercial" },
    targets: {
      primary_query: "plumber eastport",
      supporting_queries: [],
      topics: ["water heater repair"],
      entities: ["Eastport"],
    },
    requirements: [
      {
        requirement_id: "r1",
        target_slots: ["primary_offer"],
        placement: "FIRST_MATCH",
        required_topics: ["water heater repair"],
        required_entities: ["Eastport"],
        questions: [],
        proof_needed: [],
        required: true,
      },
    ],
    competitive_gaps: gaps,
    internal_links: [],
    aeo_geo: { answer_targets: [], schema_requirements: [] },
    metadata: { title_requirements: ["name the town"], description_requirements: [] },
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

const INVENTED_GAP = [
  {
    gap_id: "g1",
    description: "competitors do not list prices",
    donor_domains: [],
    opportunity: "publish prices",
  },
];

/**
 * A model that answers the batch with an invented gap first and corrects it
 * when the validator's rejection comes back — the shape of the bounded repair
 * the LLM service runs around `validate`.
 */
function repairingLlm(): { llm: LlmService; batchPrompts: string[]; rejections: string[] } {
  const batchPrompts: string[] = [];
  const rejections: string[] = [];
  const llm = {
    strategizeJson: async (args: { userPrompt: string; validate: (v: unknown) => unknown }) => {
      const prompt = JSON.parse(args.userPrompt) as { task: string };
      if (prompt.task === "global_route_intent_plan") {
        return args.validate({
          routes: [
            {
              route_id: "home",
              primary_query: "plumber eastport",
              primary_intent: "hire a plumber",
              journey_stage: "commercial",
            },
          ],
        });
      }
      batchPrompts.push(args.userPrompt);
      try {
        return args.validate({ routes: [blueprintRoute(INVENTED_GAP)] });
      } catch (error) {
        rejections.push((error as Error).message);
        return args.validate({ routes: [blueprintRoute([])] });
      }
    },
  } as unknown as LlmService;
  return { llm, batchPrompts, rejections };
}

describe("first-party competitive_gaps: rendered empty, enforced inside the batch repair", () => {
  it("renders competitive_gaps as [] on the first-party path, with the rule stated", () => {
    const contract = batchOutputContract({ firstParty: true });
    expect((contract.route_shape as { competitive_gaps: unknown }).competitive_gaps).toEqual([]);
    expect(contract.rules.join("\n")).toContain(FIRST_PARTY_COMPETITIVE_GAPS_HINT);
  });

  it("keeps the one-element example when a competitive landscape is present", () => {
    const contract = batchOutputContract();
    const gaps = (contract.route_shape as { competitive_gaps: unknown[] }).competitive_gaps;
    expect(gaps).toHaveLength(1);
    expect(contract.rules.join("\n")).not.toContain(FIRST_PARTY_COMPETITIVE_GAPS_HINT);
  });

  it("the batch prompt of a first-party build shows the empty array", async () => {
    const { llm, batchPrompts } = repairingLlm();
    await createSEOContentBlueprint(
      {
        client_id: "client-1",
        build_id: "build-1",
        first_party_authority: FIRST_PARTY,
        routes: [{ route_id: "home", path: "/", purpose: "primary landing" }],
        business_facts: [],
      },
      { llm, dataForSeo: NO_DATAFORSEO },
    );
    const prompt = JSON.parse(batchPrompts[0] as string) as {
      output_contract: { route_shape: { competitive_gaps: unknown } };
    };
    expect(prompt.output_contract.route_shape.competitive_gaps).toEqual([]);
  });

  it("an invented gap is rejected by the batch validator and the repaired reply seals", async () => {
    const { llm, rejections } = repairingLlm();
    const artifact = await createSEOContentBlueprint(
      {
        client_id: "client-1",
        build_id: "build-1",
        first_party_authority: FIRST_PARTY,
        routes: [{ route_id: "home", path: "/", purpose: "primary landing" }],
        business_facts: [],
      },
      { llm, dataForSeo: NO_DATAFORSEO },
    );
    expect(rejections).toEqual([
      "first-party SEOContentBlueprint must not carry competitive gaps: competitive_gaps must be [] on route(s) home",
    ]);
    expect(artifact.payload.routes[0]?.competitive_gaps).toEqual([]);
  });
});
