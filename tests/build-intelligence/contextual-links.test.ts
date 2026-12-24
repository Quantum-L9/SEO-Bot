/* L9_META
 * layer: test
 * role: contextual_link_tests
 * status: active
 */

/**
 * Links inside body copy, from the contract's request to the sealed package.
 * The producer runs whole; only the model is a double. No network.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactRef,
  internalLinkFaults,
  type LinkPlacement,
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import {
  bindContextualLinks,
  contextualLinkFindings,
  dropImpossibleLinks,
  knownRoutes,
} from "../../src/build-intelligence/contextual-links.js";
import {
  ContentRequirementUnsatisfiedError,
  createStructuredContentPackageWithEvidence,
} from "../../src/build-intelligence/structured-content.js";
import {
  fileStructuredContentResumeStore,
  type StructuredContentResumeStore,
} from "../../src/build-intelligence/structured-content-resume.js";
import type { LlmService } from "../../src/services/llm.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const ref: ArtifactRef = {
  artifact_type: "website_build_blueprint",
  artifact_id: "x",
  payload_digest: "y",
};

function contractRoute(
  id: string,
  path: string,
  query: string,
  links: Array<{ target_route_id: string; placement?: LinkPlacement }> = [],
): PageContentContractRoute {
  const section = (section_id: string, component_class: string) => ({
    section_id,
    component_class,
    objective: `explain ${section_id}`,
    slots: ["service_overview" as const],
    content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
    allowed_fact_ids: ["f1"],
    proof_requirements: [],
    acceptance_tests: [],
  });
  return {
    route_id: id,
    path,
    purpose: `Page ${id}`,
    search_context: {
      primary_intent: "hire",
      secondary_intents: [],
      primary_query: query,
      supporting_queries: [],
      topics: ["planning"],
      entities: ["Harbor Works"],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: [
      {
        fact_id: "f1",
        key: "company_name",
        value: "Harbor Works",
        verified: true,
        source_refs: [],
      },
    ],
    sections: [section("hero", "hero"), section("body", "service_overview"), section("ask", "cta")],
    internal_link_requirements: links.map((link) => ({ ...link, purpose: "next step" })),
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

const LINKED = contractRoute("home", "/", "dock planning help", [
  { target_route_id: "pier-repair", placement: "contextual" },
]);
const TARGET = contractRoute("pier-repair", "/services/pier-repair", "wooden pier repair");
const SITE = [LINKED, TARGET];

const LEAD = "Every dock starts with a slow walk along the water with the owner.";
const NAMES_TARGET =
  "When boards have gone soft we plan the pier repair before any new timber goes in.";
const NAMES_NOTHING = "When boards have gone soft we plan the work before any new timber goes in.";

function draft(body: string, anchor = "pier repair"): StructuredContentRoute {
  return {
    route_id: "home",
    path: "/",
    metadata: { title: "Dock planning help", description: "Plan a dock with Harbor Works." },
    sections: [
      { section_id: "hero", blocks: [{ kind: "paragraph", text: LEAD }] },
      { section_id: "body", blocks: [{ kind: "paragraph", text: body }] },
      { section_id: "ask", blocks: [] },
    ],
    faqs: [],
    internal_links: [{ target_route_id: "pier-repair", anchor_text: anchor }],
    schema_content_inputs: {},
  };
}

const PIER_PAGE: StructuredContentRoute = {
  ...draft("Old pilings are checked one at a time, from the shore outward."),
  route_id: "pier-repair",
  path: "/services/pier-repair",
  metadata: { title: "Pier repair", description: "Repairs for older piers." },
  sections: [
    {
      section_id: "hero",
      blocks: [
        { kind: "paragraph", text: "A worn pier can often be saved without a full rebuild." },
      ],
    },
    {
      section_id: "body",
      blocks: [
        {
          kind: "paragraph",
          text: "Old pilings are checked one at a time, from the shore outward to deep water.",
        },
      ],
    },
    { section_id: "ask", blocks: [] },
  ],
  internal_links: [],
};

describe("bindContextualLinks", () => {
  it("links the writer's own words where the copy says them", () => {
    expect(bindContextualLinks(draft(NAMES_TARGET), LINKED, SITE)).toEqual({
      links: [
        {
          section_id: "body",
          block_index: 0,
          target_route_id: "pier-repair",
          anchor_text: "pier repair",
        },
      ],
      unbound: [],
    });
  });

  it("uses the copy's spelling, and the target's path when the writer's anchor is not in the copy", () => {
    const { links } = bindContextualLinks(
      draft("Pier Repair comes first when boards have gone soft.", "Mending old piers"),
      LINKED,
      SITE,
    );
    expect(links[0]?.anchor_text).toBe("Pier Repair");
  });

  it("prefers the body to the opening section, and never links a form, a CTA band or a quote", () => {
    const route = draft(NAMES_TARGET);
    route.sections[0] = { section_id: "hero", blocks: [{ kind: "paragraph", text: NAMES_TARGET }] };
    expect(bindContextualLinks(route, LINKED, SITE).links[0]?.section_id).toBe("body");

    const onlyInCta = draft(NAMES_NOTHING);
    onlyInCta.sections[2] = {
      section_id: "ask",
      blocks: [{ kind: "paragraph", text: NAMES_TARGET }],
    };
    expect(bindContextualLinks(onlyInCta, LINKED, SITE).unbound).toEqual(["pier-repair"]);

    const onlyInQuote = draft(NAMES_NOTHING);
    onlyInQuote.sections[1]?.blocks.push({ kind: "quote", text: NAMES_TARGET, attribution: "A" });
    expect(bindContextualLinks(onlyInQuote, LINKED, SITE).unbound).toEqual(["pier-repair"]);
  });

  it("never links words another page also claims, a word said twice, or a generic anchor", () => {
    // "planning" and "Harbor Works" belong to both pages.
    const shared = draft("Harbor Works does the planning with you.", "Mending old piers");
    expect(bindContextualLinks(shared, LINKED, SITE).unbound).toEqual(["pier-repair"]);
    const twice = draft("A pier repair is still a pier repair in winter.");
    expect(bindContextualLinks(twice, LINKED, SITE).unbound).toEqual(["pier-repair"]);
    const generic = draft("To see the steps, click here.", "click here");
    expect(bindContextualLinks(generic, LINKED, SITE).unbound).toEqual(["pier-repair"]);
  });

  it("never links an ordinary word that happens to be a page's name", () => {
    for (const [path, topic, copy] of [
      ["/about", "company", "Tell us about your dock before the first visit."],
      ["/work", "projects", "Crews work from a barge when the tide allows it."],
      ["/contact", "support", "You have one contact on site and we support your crew."],
      ["/about-us", "company", "Ask anyone about us and they will say the same."],
      ["/our-work", "projects", "We stand behind our work through every season."],
    ] as const) {
      const target = contractRoute("t", path, `${topic} page of the firm`);
      target.search_context.topics = [topic];
      const from = contractRoute("home", "/", "dock planning help", [
        { target_route_id: "t", placement: "contextual" },
      ]);
      const route = draft(copy);
      const name = path.slice(1);
      const single = name.includes("-") ? [] : [name, name.replace(/^./, (c) => c.toUpperCase())];
      for (const anchor of ["Read more", ...single]) {
        route.internal_links = [{ target_route_id: "t", anchor_text: anchor }];
        expect(
          bindContextualLinks(route, from, [from, target]).unbound,
          `${copy} ${anchor}`,
        ).toEqual(["t"]);
      }
    }
  });

  it("never links the FAQ", () => {
    const withFaq = structuredClone(LINKED);
    const body = withFaq.sections[1];
    if (body) {
      body.component_class = "faq";
      body.slots = ["faq"];
    }
    expect(bindContextualLinks(draft(NAMES_TARGET), withFaq, [withFaq, TARGET]).unbound).toEqual([
      "pier-repair",
    ]);
  });

  it("gives two targets separate words", () => {
    const route = contractRoute("home", "/", "dock planning help", [
      { target_route_id: "pier-repair", placement: "contextual" },
      { target_route_id: "pier-lighting", placement: "contextual" },
    ]);
    const site = [route, TARGET, contractRoute("pier-lighting", "/pier-lighting", "pier lighting")];
    const copy = draft("We plan pier repair and pier lighting together.");
    const { links, unbound } = bindContextualLinks(copy, route, site);
    expect(unbound).toEqual([]);
    expect(links.map((link) => link.anchor_text)).toEqual(["pier repair", "pier lighting"]);
    expect(
      internalLinkFaults({
        route: { ...copy, contextual_links: links },
        requirements: route.internal_link_requirements,
        site: knownRoutes(site),
      }),
    ).toEqual([]);
  });

  it("asks for nothing when the contract states no placement", () => {
    const plain = contractRoute("home", "/", "dock planning help", [
      { target_route_id: "pier-repair" },
    ]);
    expect(bindContextualLinks(draft(NAMES_TARGET), plain, SITE)).toEqual({
      links: [],
      unbound: [],
    });
    expect(contextualLinkFindings(draft(NAMES_NOTHING), plain, SITE)).toEqual([]);
  });
});

describe("dropImpossibleLinks", () => {
  it("removes a link to the page itself, to a page that does not exist, and a repeat", () => {
    const route = draft(NAMES_TARGET);
    route.internal_links = [
      { target_route_id: "home", anchor_text: "Home" },
      { target_route_id: "nowhere", anchor_text: "Nowhere" },
      { target_route_id: "pier-repair", anchor_text: "Learn more" },
      { target_route_id: "pier-repair", anchor_text: "pier repair" },
    ];
    const site = knownRoutes(SITE);
    expect(dropImpossibleLinks(route, LINKED, site).internal_links).toEqual([
      { target_route_id: "pier-repair", anchor_text: "pier repair" },
    ]);
    // Both say something; the copy says only one of them.
    route.internal_links = [
      { target_route_id: "pier-repair", anchor_text: "Repairing piers" },
      { target_route_id: "pier-repair", anchor_text: "boards have gone soft" },
    ];
    expect(dropImpossibleLinks(route, LINKED, site).internal_links).toEqual([
      { target_route_id: "pier-repair", anchor_text: "boards have gone soft" },
    ]);
    // Words that only a call to action says cannot carry the link.
    route.sections = route.sections.map((section) =>
      section.section_id === "ask"
        ? { ...section, blocks: [{ kind: "paragraph", text: "Repairing piers starts here." }] }
        : section,
    );
    expect(dropImpossibleLinks(route, LINKED, site).internal_links).toEqual([
      { target_route_id: "pier-repair", anchor_text: "boards have gone soft" },
    ]);
  });
});

/** Runs the producer with a model that replies with `replies` for the home page, in order. */
async function produce(
  replies: StructuredContentRoute[],
  site = SITE,
  resume: StructuredContentResumeStore | false = false,
) {
  const prompts: string[] = [];
  const llm = {
    async executePolicyJson(
      operation: string,
      args: {
        userPrompt: string;
        validate: (value: unknown) => unknown;
        callCounter?: { value: number };
      },
    ) {
      if (args.callCounter) args.callCounter.value += 1;
      if (operation === "CONTENT_VALIDATION")
        return args.validate({
          seo_blueprint_passed: true,
          contract_passed: true,
          unsupported_claims: [],
          failed_requirements: [],
        });
      if (args.userPrompt.includes('"purpose": "Page pier-repair"'))
        return args.validate(PIER_PAGE);
      prompts.push(args.userPrompt);
      return args.validate(replies.length > 1 ? replies.shift() : replies[0]);
    },
  } as unknown as LlmService;
  const contract: PageContentContractArtifact = sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: "harbor",
    build_id: "b1",
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload: {
      schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
      compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
      inputs: {
        website_build_blueprint: ref,
        seo_content_blueprint: { ...ref, artifact_type: "seo_content_blueprint" },
        business_facts_digest: "abc",
      },
      routes: site,
    },
  });
  const result = await createStructuredContentPackageWithEvidence(
    { client_id: "harbor", build_id: "b1", page_content_contract: contract },
    { llm, resume },
  );
  return { ...result, prompts };
}

describe("a contextual requirement in the content producer", () => {
  it("is asked for in the prompt, found in the accepted copy, and sealed without changing a word", async () => {
    const { artifact, prompts, evidence } = await produce([draft(NAMES_TARGET)]);
    expect(prompts[0]).toContain('Name route \\"pier-repair\\"');
    const home = artifact.payload.routes[0];
    expect(home?.contextual_links).toEqual([
      {
        section_id: "body",
        block_index: 0,
        target_route_id: "pier-repair",
        anchor_text: "pier repair",
      },
    ]);
    expect(home?.sections).toEqual(draft(NAMES_TARGET).sections);
    expect(evidence.repair_attempts).toBe(0);
  });

  it("goes to the one repair when the copy never names the page", async () => {
    const { artifact, prompts, evidence } = await produce([
      draft(NAMES_NOTHING),
      draft(NAMES_TARGET),
    ]);
    expect(evidence.repair_attempts).toBe(1);
    expect(prompts[1]).toContain("CONTEXTUAL_LINK: ");
    // The repair may write the sentence in any section, so none is frozen.
    expect(prompts[1]).not.toContain("sections_to_change");
    expect(artifact.payload.routes[0]?.contextual_links).toHaveLength(1);
  });

  it("fails typed when the repair does not name it either", async () => {
    const error = await produce([draft(NAMES_NOTHING)]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ContentRequirementUnsatisfiedError);
    expect((error as ContentRequirementUnsatisfiedError).failedRequirements.join("\n")).toContain(
      'the body copy never names route "pier-repair"',
    );
  });

  it("repairs an anchor that says nothing about its page, and warns the writer first", async () => {
    const listed = contractRoute("home", "/", "dock planning help", [
      { target_route_id: "pier-repair", placement: "related" },
    ]);
    const { artifact, prompts } = await produce(
      [draft(NAMES_TARGET, "Learn more"), draft(NAMES_TARGET)],
      [listed, TARGET],
    );
    expect(prompts[0]).toContain("says what that page is about");
    expect(prompts[1]).toContain("GENERIC_ANCHOR: ");
    expect(artifact.payload.routes[0]).not.toHaveProperty("contextual_links");
  });

  it("judges a contract without placements as before: same prompt, no repair, same package", async () => {
    const plain = contractRoute("home", "/", "dock planning help", [
      { target_route_id: "pier-repair" },
    ]);
    const { artifact, prompts, evidence } = await produce(
      [draft(NAMES_NOTHING, "Our services")],
      [plain, TARGET],
    );
    expect(evidence.repair_attempts).toBe(0);
    expect(prompts[0]).not.toContain("says what that page is about");
    expect(artifact.payload.routes[0]).not.toHaveProperty("contextual_links");
    expect(artifact.payload.routes[0]?.internal_links[0]?.anchor_text).toBe("Our services");
  });

  it("refuses, before any model call, a contextual link on a page without prose", async () => {
    const form = contractRoute("home", "/", "dock planning help", [
      { target_route_id: "pier-repair", placement: "contextual" },
    ]);
    form.sections = form.sections.filter((section) => section.section_id === "ask");
    const error = await produce([draft(NAMES_TARGET)], [form, TARGET]).catch((caught) => caught);
    expect(String(error)).toContain("a contextual link needs a section of prose");
  });

  it("freezes no section in the repair, whatever the target's purpose says", async () => {
    const worded = structuredClone(LINKED);
    for (const link of worded.internal_link_requirements)
      link.purpose = 'The main internal link of section "hero", see metadata. for more';
    const { prompts } = await produce(
      [draft(NAMES_NOTHING), draft(NAMES_TARGET)],
      [worded, TARGET],
    );
    expect(prompts[1]).toContain("CONTEXTUAL_LINK: ");
    expect(prompts[1]).not.toContain("sections_to_change");
  });

  it("locates the links again in a stored route, and regenerates one that lost its words", async () => {
    const files = fileStructuredContentResumeStore(mkdtempSync(join(tmpdir(), "links-resume-")));
    const kept: StructuredContentResumeStore = {
      load: (lookup, now) => files.load(lookup, now),
      save: (input, now) => files.save(input, now),
      sweepExpired: (now) => files.sweepExpired(now),
      // As if the first request had failed after its routes were accepted.
      clear: () => undefined,
    };
    const first = await produce([draft(NAMES_TARGET)], SITE, kept);
    const second = await produce([draft(NAMES_TARGET)], SITE, kept);
    expect(second.prompts).toEqual([]);
    expect(second.artifact.payload.routes[0]?.contextual_links).toEqual(
      first.artifact.payload.routes[0]?.contextual_links,
    );

    const edited: StructuredContentResumeStore = {
      ...kept,
      load: (lookup, now) => {
        const loaded = files.load(lookup, now);
        if (loaded.record?.route_id === "home") loaded.record.route = draft(NAMES_NOTHING);
        return loaded;
      },
    };
    const third = await produce([draft(NAMES_TARGET)], SITE, edited);
    expect(third.prompts).toHaveLength(1);
    expect(third.artifact.payload.routes[0]?.contextual_links).toHaveLength(1);
  });
});
