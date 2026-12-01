/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 9 lane LIVE-F-7. Live run c9-live-6 (2026-12-01) failed terminally
 * on /crm-transformation with, identical before and after the one repair:
 *
 *   DUPLICATE_CONTENT: faqs[0].answer (faq_answer) repeats
 *   sections.spec-component-3.blocks[0] (88% 3-word-shingle similarity, limit
 *   60%): "No. Customer CRM records remain with the customer's system of
 *   record. Quantum AI Partners connects to and enriches th…"
 *
 * The log carries the first 117 characters of the FAQ answer; the rest of each
 * text below is written in the same words so the real finder scores the pair
 * the way the run did. Every finding here comes from findContentFindings, never
 * written by hand.
 */

import { readFileSync } from "node:fs";
import {
  isSpecFactVerbatim,
  type PageContentContractRoute,
  type StructuredContentRoute,
  specFactIndex,
  type VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import { findContentFindings } from "../../src/build-intelligence/content-duplication.js";
import {
  parseSamePageDuplicate,
  resolveSamePageDuplicates,
  samePageDuplicateRepairInstruction,
} from "../../src/build-intelligence/same-page-duplicates.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/* ── The recorded /crm-transformation contract ─────────────────────────────── */

interface QapReplayRequirements {
  business_facts: VerifiedBusinessFact[];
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

function crmContract(): PageContentContractRoute {
  const recorded = QAP.contract_routes.find((route) => route.path === "/crm-transformation");
  if (!recorded) throw new Error("fixture route /crm-transformation missing");
  const { business_fact_ids, sections, ...rest } = recorded;
  const factsById = new Map(QAP.business_facts.map((fact) => [fact.fact_id, fact]));
  return structuredClone({
    ...rest,
    search_context: {
      primary_intent: "",
      secondary_intents: [],
      primary_query: "",
      supporting_queries: [],
      topics: [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: business_fact_ids.flatMap((id) => factsById.get(id) ?? []),
    sections: sections.map((section) => {
      const omitted = {
        objective: section.component_class,
        slots: [],
        allowed_fact_ids: business_fact_ids,
        acceptance_tests: [],
      };
      const omittedRequirements = { requirement_ids: [], questions: [] };
      return {
        ...omitted,
        ...section,
        content_requirements: { ...omittedRequirements, ...section.content_requirements },
      };
    }),
    internal_link_requirements: [],
    acceptance_tests: [],
  } as PageContentContractRoute);
}

/* ── The live pair ─────────────────────────────────────────────────────────── */

const BODY =
  "Customer CRM records remain with the customer's system of record. Quantum AI Partners connects to and enriches those records, then maps the relationships between accounts and contacts.";
const FAQ_ANSWER =
  "No. Customer CRM records remain with the customer's system of record. Quantum AI Partners connects to and enriches those records and maps the relationships between accounts and contacts.";

const DISTINCT: Record<string, string> = {
  "spec-component-1":
    "CRM Transformation turns scattered account rows into a picture of how buyers, owners and deals actually connect.",
  "spec-component-2":
    "A spreadsheet of contacts hides which champion links two accounts; a graph of those links shows it at a glance.",
  "spec-component-4":
    "The dimensional view on this page is a conceptual illustration of the model, drawn to explain the idea.",
  "spec-component-5":
    "Work starts by connecting the existing CRM, then enriching records and inferring links the evidence supports.",
  "spec-component-6":
    "Two questions come up in nearly every first call about this service, answered briefly below.",
  "spec-component-7":
    "Bring one account you think is under-served, and we will walk through what its relationships reveal.",
};

type Faq = StructuredContentRoute["faqs"][number];
const DUPLICATE_FAQ: Faq = { question: "Do we have to replace our CRM?", answer: FAQ_ANSWER };
const DEMO_FAQ: Faq = {
  question: "Is the 3D graph a live product demo?",
  answer:
    "It is a conceptual illustration that explains the relationship model; it is not a running product someone can log into.",
};
const RECORDS_FAQ: Faq = {
  question: "Where do our CRM records live?",
  answer:
    "They stay in the system your team already uses; the engagement reads them for analysis and leaves ownership where it was.",
};

function crmCopy(
  contract: PageContentContractRoute,
  faqs: Faq[],
  blocks: Record<string, string[]> = {},
): StructuredContentRoute {
  return {
    route_id: contract.route_id,
    path: contract.path,
    metadata: {
      title: "CRM Transformation | Quantum AI Partners",
      description: "How CRM Transformation reveals the relationships inside existing records.",
    },
    sections: contract.sections.map((section, index) => ({
      section_id: section.section_id,
      heading: `Part ${index + 1}: ${section.component_class.replaceAll("_", " ")} in practice`,
      blocks: (
        blocks[section.section_id] ??
        (section.section_id === "spec-component-3" ? [BODY] : [DISTINCT[section.section_id] ?? ""])
      ).map((text) => ({ kind: "paragraph" as const, text })),
    })),
    faqs,
    internal_links: [],
    schema_content_inputs: {},
  } as unknown as StructuredContentRoute;
}

const findingsOf = (route: StructuredContentRoute, contract: PageContentContractRoute) =>
  findContentFindings(route, contract, []);

/* ── 1. The facts ──────────────────────────────────────────────────────────── */

describe("c9-live-6: what the repeated text is", () => {
  const policy = QAP.business_facts.find((fact) => fact.fact_id === "fact-existing_crm_policy");

  it("the finder reports exactly the live pair, FAQ answer first", () => {
    const contract = crmContract();
    const findings = findingsOf(
      crmCopy(contract, [DUPLICATE_FAQ, DEMO_FAQ, RECORDS_FAQ]),
      contract,
    );
    expect(findings).toEqual([
      expect.stringMatching(
        /^DUPLICATE_CONTENT: faqs\[0\]\.answer \(faq_answer\) repeats sections\.spec-component-3\.blocks\[0\] \(\d+% 3-word-shingle similarity, limit 60%\): "No\. Customer CRM records remain with the customer's system of record\. Quantum AI Partners connects to and enriches th/,
      ),
    ]);
  });

  it("is the client's existing_crm_policy fact in part, not verbatim: no sentence of either unit is a spec fact", () => {
    expect(policy?.value).toBe(
      "Customer CRM records remain with the customer's system of record; integration is scoped per engagement, not presented as a live website integration.",
    );
    const index = specFactIndex(QAP.business_facts.map((fact) => fact.value));
    const sentences = [BODY, FAQ_ANSWER].flatMap((text) => text.split(/(?<=[.!?])\s+/));
    expect(sentences.filter((sentence) => isSpecFactVerbatim(sentence, index))).toEqual([]);
  });
});

/* ── 2. The ruling: removal when safe, the typed failure otherwise ─────────── */

/** The recorded contract with its FAQ section requiring no question. */
function crmContractWithoutRequiredQuestions(): PageContentContractRoute {
  const contract = crmContract();
  for (const section of contract.sections) section.content_requirements.questions = [];
  return contract;
}

const OTHER_PARAGRAPH =
  "Enrichment adds the missing titles and reporting lines, and every inferred link keeps a pointer to the evidence behind it.";

describe("c9-live-6 on a route whose FAQ section requires questions: no FAQ item is removed", () => {
  // The recorded /crm-transformation FAQ section requires two questions.

  it("removes the earlier body paragraph instead, when its section keeps another block", () => {
    const contract = crmContract();
    const route = crmCopy(contract, [DUPLICATE_FAQ, DEMO_FAQ, RECORDS_FAQ], {
      "spec-component-3": [BODY, OTHER_PARAGRAPH],
    });
    const findings = findingsOf(route, contract);
    const resolution = resolveSamePageDuplicates(route, contract, findings);
    if (!resolution.resolved) throw new Error(resolution.reason);
    expect(resolution.route.faqs).toEqual(route.faqs);
    const section = resolution.route.sections.find((s) => s.section_id === "spec-component-3");
    expect(section?.blocks).toEqual([{ kind: "paragraph", text: OTHER_PARAGRAPH }]);
    expect(findingsOf(resolution.route, contract)).toEqual([]);
    const similarity = parseSamePageDuplicate(findings[0] as string)?.similarity;
    expect(resolution.removals).toEqual([
      `SAME_PAGE_DUPLICATE_REMOVED: sections.spec-component-3.blocks[0] (paragraph) removed after the one bounded repair: faqs[0].answer repeated sections.spec-component-3.blocks[0] on the same page (${similarity}% 3-word-shingle similarity, limit 60%); faqs[0].answer is kept unchanged, and the route was re-validated against its contract`,
    ]);
    // The input is never mutated.
    expect(route.sections.find((s) => s.section_id === "spec-component-3")?.blocks).toHaveLength(2);
  });

  it("fails as today when the body paragraph is its section's only block (the live shape)", () => {
    const contract = crmContract();
    const route = crmCopy(contract, [DUPLICATE_FAQ, DEMO_FAQ, RECORDS_FAQ]);
    expect(resolveSamePageDuplicates(route, contract, findingsOf(route, contract))).toEqual({
      resolved: false,
      reason: 'removing the duplicate would leave section "spec-component-3" with no block',
    });
  });

  it("never removes an FAQ item that answers a required question in rephrased wording", () => {
    // "Where are our CRM records kept?" answers the required "Where do our CRM
    // records live?" in other words; no deterministic check would notice its loss.
    const contract = crmContract();
    const rephrased: Faq = { question: "Where are our CRM records kept?", answer: FAQ_ANSWER };
    const route = crmCopy(contract, [rephrased, DEMO_FAQ, RECORDS_FAQ]);
    const findings = findingsOf(route, contract);
    expect(findings).toEqual([expect.stringMatching(/^DUPLICATE_CONTENT: faqs\[0\]\.answer /)]);
    const resolution = resolveSamePageDuplicates(route, contract, findings);
    expect(resolution.resolved).toBe(false);
    // With a removable body paragraph, the FAQ item still stays and the body goes.
    const withSpare = crmCopy(contract, [rephrased, DEMO_FAQ, RECORDS_FAQ], {
      "spec-component-3": [BODY, OTHER_PARAGRAPH],
    });
    const spare = resolveSamePageDuplicates(withSpare, contract, findingsOf(withSpare, contract));
    if (!spare.resolved) throw new Error(spare.reason);
    expect(spare.route.faqs[0]).toEqual(rephrased);
  });
});

describe("c9-live-6 on a route whose FAQ section requires no question: the FAQ item is removed", () => {
  it("removes faqs[0], keeps the body paragraph, and records both locations and the similarity", () => {
    const contract = crmContractWithoutRequiredQuestions();
    const route = crmCopy(contract, [DUPLICATE_FAQ, DEMO_FAQ, RECORDS_FAQ]);
    const findings = findingsOf(route, contract);
    const resolution = resolveSamePageDuplicates(route, contract, findings);
    if (!resolution.resolved) throw new Error(resolution.reason);
    expect(resolution.route.faqs).toEqual([DEMO_FAQ, RECORDS_FAQ]);
    expect(resolution.route.sections).toEqual(route.sections);
    expect(findingsOf(resolution.route, contract)).toEqual([]);
    const similarity = parseSamePageDuplicate(findings[0] as string)?.similarity;
    expect(resolution.removals).toEqual([
      `SAME_PAGE_DUPLICATE_REMOVED: faqs[0].answer (faq_answer) removed after the one bounded repair: faqs[0].answer repeated sections.spec-component-3.blocks[0] on the same page (${similarity}% 3-word-shingle similarity, limit 60%); sections.spec-component-3.blocks[0] is kept unchanged, and the route was re-validated against its contract`,
    ]);
    expect(route.faqs).toHaveLength(3);
  });
});

describe("what is never removed", () => {
  it("a section's only unit", () => {
    const contract = crmContract();
    // The later paragraph is the only block of spec-component-5.
    const route = crmCopy(contract, [DEMO_FAQ, RECORDS_FAQ], { "spec-component-5": [FAQ_ANSWER] });
    const findings = findingsOf(route, contract);
    expect(findings).toEqual([
      expect.stringMatching(
        /^DUPLICATE_CONTENT: sections\.spec-component-5\.blocks\[0\] \(paragraph\) repeats sections\.spec-component-3\.blocks\[0\]/,
      ),
    ]);
    expect(resolveSamePageDuplicates(route, contract, findings)).toEqual({
      resolved: false,
      reason: 'removing the duplicate would leave section "spec-component-5" with no block',
    });
  });

  it("a hero or CTA unit", () => {
    const contract = crmContract();
    const hero = crmCopy(contract, [DEMO_FAQ, RECORDS_FAQ], {
      "spec-component-3": [BODY],
      "spec-component-1": [DISTINCT["spec-component-1"] as string, FAQ_ANSWER],
    });
    // Reading order puts the hero first, so the body paragraph is the later unit here;
    // a hero duplicate is created by repeating the hero in the final CTA instead.
    const cta = crmCopy(contract, [DEMO_FAQ, RECORDS_FAQ], {
      "spec-component-7": [DISTINCT["spec-component-7"] as string, BODY],
    });
    for (const route of [hero, cta]) {
      const findings = findingsOf(route, contract);
      expect(findings.length).toBeGreaterThan(0);
      const resolution = resolveSamePageDuplicates(route, contract, findings);
      if (route === cta) {
        expect(resolution).toEqual({
          resolved: false,
          reason: "sections.spec-component-7.blocks[1] is in a hero or CTA section",
        });
      } else {
        // The later unit is spec-component-3's only block: refused too.
        expect(resolution.resolved).toBe(false);
      }
    }
  });

  it("a heading: a restated heading is HEADING_RESTATED, which is never resolved here", () => {
    const contract = crmContract();
    const heading = "Part 3: enrichment and evidence in practice";
    const finding = `HEADING_RESTATED: sections.spec-component-3.blocks[0] (paragraph) restates the heading at sections.spec-component-3.heading (90% 3-word-shingle similarity, limit 60%): "${heading}". Never repeat a heading as body copy or as a quote; write new body copy.`;
    const route = crmCopy(contract, [DEMO_FAQ, RECORDS_FAQ]);
    expect(resolveSamePageDuplicates(route, contract, [finding])).toEqual({
      resolved: false,
      reason: `not a same-page duplicate: ${finding}`,
    });
  });

  it("a copy of another route's unit, or any route with another kind of finding left", () => {
    const contract = crmContract();
    const route = crmCopy(contract, [DUPLICATE_FAQ, DEMO_FAQ, RECORDS_FAQ]);
    const crossRoute =
      'DUPLICATE_CONTENT: faqs[0].answer (faq_answer) repeats route "/" sections.spec-component-2.blocks[0] (88% 3-word-shingle similarity, limit 60%): "x". Rewrite it with wording specific to this route and section.';
    expect(resolveSamePageDuplicates(route, contract, [crossRoute]).resolved).toBe(false);
    const mixed = [
      ...findingsOf(route, contract),
      'BUILD_MECHANICS_IN_COPY: sections.spec-component-7.blocks[0] says "endpoint", which describes how the site is built.',
    ];
    expect(resolveSamePageDuplicates(route, contract, mixed).resolved).toBe(false);
  });
});

/* ── 3. The repair prompt ──────────────────────────────────────────────────── */

describe("the one repair is told both locations and which one to rewrite", () => {
  it("names the FAQ answer to rewrite, the body to keep, and keeps a verified fact verbatim once", () => {
    const contract = crmContract();
    const [finding] = findingsOf(
      crmCopy(contract, [DUPLICATE_FAQ, DEMO_FAQ, RECORDS_FAQ]),
      contract,
    );
    const instruction = samePageDuplicateRepairInstruction(finding as string) ?? "";
    expect(instruction).toContain(
      "faqs[0].answer repeats sections.spec-component-3.blocks[0] on this same page",
    );
    expect(instruction).toContain(
      "Keep sections.spec-component-3.blocks[0] as it is and rewrite faqs[0].answer.",
    );
    expect(instruction).toContain(
      "Rewrite the FAQ answer so it answers its question in different words, or adds something the body does not say.",
    );
    expect(instruction).toContain(
      "the fact stays verbatim at sections.spec-component-3.blocks[0] only, and faqs[0].answer must paraphrase it",
    );
  });

  it("gives no same-page guidance for a copy of another route", () => {
    expect(
      samePageDuplicateRepairInstruction(
        'DUPLICATE_CONTENT: faqs[0].answer (faq_answer) repeats route "/" sections.spec-component-2.blocks[0] (88% 3-word-shingle similarity, limit 60%): "x".',
      ),
    ).toBeUndefined();
  });
});
