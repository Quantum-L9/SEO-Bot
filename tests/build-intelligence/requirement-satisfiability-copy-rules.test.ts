/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 9 lane LIVE-F-4. Live run c9-live-4 (2026-12-01) stopped before any
 * content call: SEO-Bot refused the page-content contract with
 *
 *   CONTENT_REQUIREMENT_CONTRADICTION: route "/" sections.spec-component-3
 *   .content_requirements.entities[1] requires "CRM Transformation", which the
 *   internal-label rule (INTERNAL_LABEL) forbids ("crm_transformation")
 *
 * The requirement was satisfiable: INTERNAL_LABEL rejects a copy unit whose
 * whole text IS the section's component name (an eyebrow or short label),
 * while coverage accepts the phrase anywhere in the route's prose. The branch
 * is removed. This file holds:
 *
 *   1. the live failure, now accepted, with copy that passes both rules;
 *   2. an audit of the contract-stage check over the recorded QAP contract,
 *      plain and with every recorded phrase placed on every section;
 *   3. for each rule the check still enforces (build_mechanics,
 *      forbidden_claim), a property: the check rejects a requirement exactly
 *      when the copy that satisfies it fails that rule's own function. For the
 *      removed internal_label branch: every section-name entity is satisfied
 *      by copy the rule's own function passes.
 */

import { readFileSync } from "node:fs";
import {
  internalComponentLabel,
  type PageContentContractRoute,
  type SEOContentBlueprintRoute,
  type StructuredContentRoute,
  type VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import {
  checkRouteGrounding,
  significantTokens,
} from "../../src/build-intelligence/claim-grounding.js";
import {
  BUILD_MECHANICS_TERMS,
  findContentFindings,
} from "../../src/build-intelligence/content-duplication.js";
import {
  contractRequirementConflicts,
  describeRequirementConflict,
  type RequirementConflict,
} from "../../src/build-intelligence/requirement-satisfiability.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/* ── The recorded QAP contract (verbatim subset, see the fixture's provenance) ─ */

interface QapReplayRequirements {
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
const FACTS_BY_ID = new Map(QAP.business_facts.map((fact) => [fact.fact_id, fact]));

/** A full contract route from the recorded subset; fields the subset omits are empty. */
function qapContractRoute(path: string): PageContentContractRoute {
  const recorded = QAP.contract_routes.find((route) => route.path === path);
  if (!recorded) throw new Error(`fixture route ${path} missing`);
  const { business_fact_ids, sections, ...rest } = recorded;
  const businessFacts = business_fact_ids.map((id) => {
    const fact = FACTS_BY_ID.get(id);
    if (!fact) throw new Error(`fixture fact ${id} missing`);
    return fact;
  });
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
    business_facts: businessFacts,
    sections: sections.map((section) => {
      // The recorded subset omits these fields; the typed section does not.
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

const QAP_PATHS = QAP.contract_routes.map((route) => route.path);

/** "crm_transformation" as a writer would name it: "CRM Transformation" style, title case. */
const titled = (componentClass: string): string =>
  internalComponentLabel(componentClass).replace(/\b[a-z]/g, (letter) => letter.toUpperCase());

/* ── Copy builders ──────────────────────────────────────────────────────────── */

type Field = "entities" | "topics" | "proof";

/**
 * The copy that meets a phrase in the least the field demands, written the
 * way the writer is instructed (structured-content.ts sectionInstructions):
 * an entity verbatim; a topic or proof as the STEMMED significant tokens the
 * writer is given ("lead endpoints" gives "endpoint"), set apart so a
 * multi-word claim the phrase names is never written whole. A proof with no
 * significant token is matched as a phrase, so it is written verbatim too.
 */
function minimalCopyText(phrase: string, field: Field): string {
  const tokens = significantTokens(phrase);
  if (field === "entities" || tokens.length === 0) return phrase;
  return tokens.join("; ");
}

/** A route whose every section is one heading and one paragraph sentence. */
function copyFor(
  contractRoute: PageContentContractRoute,
  paragraphs: Map<string, string>,
  eyebrows: Map<string, string> = new Map(),
): StructuredContentRoute {
  return {
    route_id: contractRoute.route_id,
    path: contractRoute.path,
    metadata: {
      title: "Quantum AI Partners",
      description: "Quantum AI Partners works with revenue teams.",
    },
    sections: contractRoute.sections.map((section, index) => ({
      section_id: section.section_id,
      ...(eyebrows.has(section.section_id) ? { eyebrow: eyebrows.get(section.section_id) } : {}),
      heading: `Part ${index + 1} of the engagement`,
      blocks: [
        {
          kind: "paragraph",
          text:
            paragraphs.get(section.section_id) ??
            `Section ${index + 1} explains one part of the engagement in plain terms.`,
        },
      ],
    })),
    faqs: [],
    internal_links: [],
  } as unknown as StructuredContentRoute;
}

/** Coverage failures (entities, topics) for one copy; proof is guidance. */
function coverageGaps(copy: StructuredContentRoute, route: PageContentContractRoute): string[] {
  return checkRouteGrounding(copy, route).failures.filter((failure) =>
    /: required (entity|topic) /.test(failure),
  );
}

const forbiddenClaimFailures = (copy: StructuredContentRoute, route: PageContentContractRoute) =>
  checkRouteGrounding(copy, route).failures.filter((failure) =>
    failure.includes(": contains forbidden claim "),
  );

const ruleFindings = (
  copy: StructuredContentRoute,
  route: PageContentContractRoute,
  prefix: "INTERNAL_LABEL" | "BUILD_MECHANICS_IN_COPY",
) => findContentFindings(copy, route, []).filter((finding) => finding.startsWith(`${prefix}:`));

/* ── 1. The live failure ─────────────────────────────────────────────────────── */

describe("c9-live-4 /: an entity that is its section's component name", () => {
  const route = (): PageContentContractRoute => {
    const home = qapContractRoute("/");
    const section = home.sections.find((entry) => entry.component_class === "crm_transformation");
    if (!section) throw new Error("recorded / has no crm_transformation section");
    section.content_requirements.entities.push("CRM Transformation");
    return home;
  };
  const crmSectionId = (contract: PageContentContractRoute): string =>
    contract.sections.find((entry) => entry.component_class === "crm_transformation")?.section_id ??
    "";

  it("is not a contradiction: the contract is accepted", () => {
    expect(contractRequirementConflicts(route()).map(describeRequirementConflict)).toEqual([]);
  });

  it("is satisfied by prose that the internal-label rule passes", () => {
    const contract = route();
    const copy = copyFor(
      contract,
      new Map([
        [
          crmSectionId(contract),
          "CRM Transformation enriches your records and shows how accounts and contacts relate.",
        ],
      ]),
    );
    expect(ruleFindings(copy, contract, "INTERNAL_LABEL")).toEqual([]);
    expect(
      checkRouteGrounding(copy, contract).failures.filter((failure) =>
        failure.includes('"CRM Transformation"'),
      ),
    ).toEqual([]);
  });

  it("the internal-label rule on copy is unchanged: the name as an eyebrow still fails", () => {
    const contract = route();
    const id = crmSectionId(contract);
    const copy = copyFor(contract, new Map(), new Map([[id, "CRM Transformation"]]));
    expect(ruleFindings(copy, contract, "INTERNAL_LABEL")).toEqual([
      expect.stringContaining(`INTERNAL_LABEL: sections.${id}.eyebrow (eyebrow)`),
    ]);
  });
});

describe("the fix is general: any entity equal to its section's component name", () => {
  // Not specific to "CRM Transformation": e.g. "Close Deals" required in the
  // close_deals section of /, /revops and /how-it-works.
  const closeDeals = (["/", "/revops", "/how-it-works"] as const).map((path) => [path] as const);

  it.each(closeDeals)(
    '%s: "Close Deals" in the close_deals section is accepted and satisfiable',
    (path) => {
      const contract = qapContractRoute(path);
      const section = contract.sections.find((entry) => entry.component_class === "close_deals");
      if (!section) throw new Error(`recorded ${path} has no close_deals section`);
      section.content_requirements.entities.push("Close Deals");
      expect(contractRequirementConflicts(contract).map(describeRequirementConflict)).toEqual([]);
      const copy = copyFor(
        contract,
        new Map([
          [
            section.section_id,
            "Close Deals is the step where approved opportunities are followed through.",
          ],
        ]),
      );
      expect(ruleFindings(copy, contract, "INTERNAL_LABEL")).toEqual([]);
      expect(
        checkRouteGrounding(copy, contract).failures.filter((failure) =>
          failure.includes('"Close Deals"'),
        ),
      ).toEqual([]);
    },
  );
});

/* ── 2. Audit: the contract-stage check over the recorded QAP contract ──────── */

/** Every copy-facing phrase the recorded blueprint holds for a route. */
function blueprintPhrases(path: string): string[] {
  const route = QAP.blueprint_routes.find((entry) => entry.path === path);
  if (!route) throw new Error(`fixture blueprint route ${path} missing`);
  return [
    ...new Set([
      ...route.targets.entities,
      ...route.targets.topics,
      ...route.requirements.flatMap((requirement) => [
        ...requirement.required_entities,
        ...requirement.required_topics,
      ]),
    ]),
  ];
}

/**
 * The recorded route with every blueprint phrase of that route, and the
 * section's own component name, required in every field of every section:
 * whichever section the contract compiler places a phrase in (c9-live-4 placed
 * "CRM Transformation" in a section named crm_transformation), the check
 * judges it here.
 */
function saturated(path: string): PageContentContractRoute {
  const route = qapContractRoute(path);
  const phrases = blueprintPhrases(path);
  for (const section of route.sections) {
    const own = titled(section.component_class);
    section.content_requirements.entities.push(...phrases, own);
    section.content_requirements.topics.push(...phrases, own);
    section.proof_requirements = [...(section.proof_requirements ?? []), ...phrases, own];
  }
  return route;
}

describe("audit: the recorded QAP contract raises no false contradiction", () => {
  it("carries the six route forbidden claims and the 16 guardrail ids on every route", () => {
    for (const path of QAP_PATHS) {
      const claims = qapContractRoute(path).forbidden_claims;
      expect(claims).toHaveLength(22);
      expect(claims.filter((claim) => /^[a-z0-9]+(_[a-z0-9]+)+$/.test(claim))).toHaveLength(16);
    }
  });

  it.each(QAP_PATHS)("contract %s as recorded: no conflict", (path) => {
    expect(contractRequirementConflicts(qapContractRoute(path))).toEqual([]);
  });

  it.each(QAP_PATHS)(
    "contract %s with every recorded phrase and its own section name in every section: no conflict",
    (path) => {
      expect(
        contractRequirementConflicts(saturated(path)).map(describeRequirementConflict),
      ).toEqual([]);
    },
  );
});

/* ── 3. Each rule, against the copy rule's own function ─────────────────────── */

/** A QAP route with no section requirement, so a case judges only what it adds. */
function bareRoute(path: string): PageContentContractRoute {
  const route = qapContractRoute(path);
  for (const section of route.sections) {
    section.content_requirements.entities = [];
    section.content_requirements.topics = [];
    section.proof_requirements = [];
  }
  return route;
}

/** One requirement, alone, on the first section of a QAP route. */
function withRequirement(
  path: string,
  field: Field,
  phrase: string,
  forbiddenClaims?: string[],
): PageContentContractRoute {
  const route = bareRoute(path);
  if (forbiddenClaims) route.forbidden_claims = forbiddenClaims;
  const section = route.sections[0];
  if (field === "entities") section.content_requirements.entities = [phrase];
  else if (field === "topics") section.content_requirements.topics = [phrase];
  else section.proof_requirements = [phrase];
  return route;
}

/** The copy that satisfies the one requirement, placed in that section's paragraph. */
function satisfyingCopy(route: PageContentContractRoute, field: Field, phrase: string) {
  const text = `Quantum AI Partners covers ${minimalCopyText(phrase, field)} with each client.`;
  return copyFor(route, new Map([[route.sections[0].section_id, text]]));
}

/** Fields the copy must cover lexically. Proof is guidance, tested separately. */
const COPY_FIELDS: readonly Field[] = ["entities", "topics"];
const FIELDS: readonly Field[] = [...COPY_FIELDS, "proof"];

/** Recorded phrases (accepted) and phrases built to name each rule's vocabulary. */
const RECORDED_PHRASES = [...new Set(QAP_PATHS.flatMap(blueprintPhrases))];

const conflictsOf = (route: PageContentContractRoute, rule: RequirementConflict["rule"]) =>
  contractRequirementConflicts(route).filter((conflict) => conflict.rule === rule);

describe("build_mechanics: rejected exactly when the satisfying copy fails BUILD_MECHANICS_IN_COPY", () => {
  const phrases = [
    ...RECORDED_PHRASES,
    ...BUILD_MECHANICS_TERMS.map((term) => `the ${term} behind the booking form`),
    "a verified lead endpoint",
    "do not mention the lead endpoint",
    "webhooks for every update",
    "endpoints and webhooks",
    "lead endpoints",
  ];
  const cases = COPY_FIELDS.flatMap((field) => phrases.map((phrase) => [field, phrase] as const));

  it.each(cases)("%s %j", (field, phrase) => {
    const route = withRequirement("/contact", field, phrase);
    const copy = satisfyingCopy(route, field, phrase);
    expect(coverageGaps(copy, route)).toEqual([]);
    const rejected = conflictsOf(route, "build_mechanics").length > 0;
    expect(ruleFindings(copy, route, "BUILD_MECHANICS_IN_COPY").length > 0).toBe(rejected);
  });

  it("the property is not vacuous: some phrases are rejected and some accepted", () => {
    const verdicts = cases.map(
      ([field, phrase]) =>
        conflictsOf(withRequirement("/contact", field, phrase), "build_mechanics").length > 0,
    );
    expect(verdicts).toContain(true);
    expect(verdicts).toContain(false);
  });

  it("proof guidance never contradicts the copy rule: the writer need not print it", () => {
    const route = withRequirement("/contact", "proof", "a verified lead endpoint");
    expect(contractRequirementConflicts(route)).toEqual([]);
  });
});

describe("build_mechanics: plurals, judged by what each field puts in the copy", () => {
  // Operator decision D20 (LIVE-F-8): BUILD_MECHANICS_IN_COPY matches plural
  // and singular forms ("our endpoints", "webhooks" fail as "endpoint" and
  // "webhook" do). LIVE-F-4 recorded the opposite as an open finding. The
  // satisfiability check reads copy through the same function, so a plural
  // requirement is refused in every field, exactly as its singular is.
  const plurals = ["webhooks for every update", "lead endpoints"] as const;

  const cases = COPY_FIELDS.flatMap((field) => plurals.map((phrase) => [field, phrase] as const));
  it.each(cases)("%s %j: refused, as its singular is", (field, phrase) => {
    const singular = phrase.replace("webhooks", "webhook").replace("endpoints", "endpoint");
    const term = singular.includes("webhook") ? "webhook" : "endpoint";
    for (const candidate of [phrase, singular]) {
      const route = withRequirement("/contact", field, candidate);
      expect(conflictsOf(route, "build_mechanics").map((c) => c.conflicts_with)).toEqual([term]);
      const copy = satisfyingCopy(route, field, candidate);
      expect(coverageGaps(copy, route)).toEqual([]);
      expect(ruleFindings(copy, route, "BUILD_MECHANICS_IN_COPY")).not.toEqual([]);
    }
  });

  it("the copy rule itself now fails plural mechanics words (D20)", () => {
    const route = withRequirement("/contact", "entities", "Quantum AI Partners");
    const copy = copyFor(
      route,
      new Map([
        [
          route.sections[0].section_id,
          "Quantum AI Partners keeps our endpoints and webhooks private.",
        ],
      ]),
    );
    const findings = ruleFindings(copy, route, "BUILD_MECHANICS_IN_COPY");
    expect(findings.some((finding) => finding.includes('says "endpoint"'))).toBe(true);
    expect(findings.some((finding) => finding.includes('says "webhook"'))).toBe(true);
  });

  it("a longer word that only contains a term ('endpointless') is not a mechanics word", () => {
    const route = withRequirement("/contact", "entities", "Quantum AI Partners");
    const copy = copyFor(
      route,
      new Map([[route.sections[0].section_id, "Quantum AI Partners runs an endpointless review."]]),
    );
    expect(ruleFindings(copy, route, "BUILD_MECHANICS_IN_COPY")).toEqual([]);
  });
});

describe("forbidden_claim: rejected exactly when the satisfying copy fails the forbidden-claim rule", () => {
  const recordedClaims = qapContractRoute("/").forbidden_claims;
  // The recorded claims, plus a one-word claim: the only kind a token field can force.
  const claims = [...recordedClaims, "guarantee"];
  const phrases = [
    ...RECORDED_PHRASES,
    ...recordedClaims,
    "no live interactive 3D demo",
    "a live interactive 3D demo or a deployed customer graph",
    "no guarantee language",
    "guaranteed closed deals or guaranteed ROI",
    "description of the steps without claiming guaranteed_roi",
  ];
  const cases = COPY_FIELDS.flatMap((field) => phrases.map((phrase) => [field, phrase] as const));

  it.each(cases)("%s %j", (field, phrase) => {
    const route = withRequirement("/", field, phrase, claims);
    const copy = satisfyingCopy(route, field, phrase);
    expect(coverageGaps(copy, route)).toEqual([]);
    const rejected = conflictsOf(route, "forbidden_claim").length > 0;
    expect(forbiddenClaimFailures(copy, route).length > 0).toBe(rejected);
  });

  it("the property is not vacuous: some phrases are rejected and some accepted", () => {
    const verdicts = cases.map(
      ([field, phrase]) =>
        conflictsOf(withRequirement("/", field, phrase, claims), "forbidden_claim").length > 0,
    );
    expect(verdicts).toContain(true);
    expect(verdicts).toContain(false);
  });

  it("proof guidance never contradicts the forbidden-claim rule", () => {
    const route = withRequirement("/", "proof", "no live demo claim", claims);
    expect(contractRequirementConflicts(route)).toEqual([]);
  });
});

describe("internal-label rule: no requirement contradicts it (branch removed)", () => {
  // Every QAP section's own component name, required in every field, is met by
  // a sentence the INTERNAL_LABEL function passes. "Rejected cannot be
  // satisfied" has no case: INTERNAL_LABEL only rejects a unit that is the
  // name and nothing else, and no coverage rule requires such a unit.
  const cases = QAP_PATHS.flatMap((path) =>
    qapContractRoute(path).sections.flatMap((section) =>
      FIELDS.map((field) => [path, section.section_id, section.component_class, field] as const),
    ),
  );

  it.each(cases)("%s %s (%s) as %s", (path, sectionId, componentClass, field) => {
    const route = bareRoute(path);
    const index = route.sections.findIndex((section) => section.section_id === sectionId);
    const name = titled(componentClass);
    const section = route.sections[index];
    section.content_requirements.entities = field === "entities" ? [name] : [];
    section.content_requirements.topics = field === "topics" ? [name] : [];
    section.proof_requirements = field === "proof" ? [name] : [];
    const copy = copyFor(
      route,
      new Map([
        [sectionId, `${minimalCopyText(name, field)} is how this part of the engagement works.`],
      ]),
    );
    expect(contractRequirementConflicts(route)).toEqual([]);
    expect(coverageGaps(copy, route)).toEqual([]);
    expect(ruleFindings(copy, route, "INTERNAL_LABEL")).toEqual([]);
  });
});
