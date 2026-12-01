/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Requirement satisfiability — a requirement SEO-Bot places on a route must
 * never contradict a rule SEO-Bot enforces on that route's copy.
 *
 * Live run c8-live-2 (2026-12-01): the blueprint required the entity "lead
 * endpoint" on /contact. The entity came from the spec's page purpose, an
 * instruction to the builder ("Until a verified HTTPS lead endpoint and
 * matching contact_form route exist, …"). The copy-hygiene gate
 * (content-duplication.ts, BUILD_MECHANICS_IN_COPY) forbids "endpoint" in
 * copy, and the coverage check (claim-grounding.ts) requires every entity
 * literally. No copy satisfies both, so the route failed terminally after its
 * one bounded repair, with the content call already paid for.
 *
 * Checked here, deterministically, before any structured-content call:
 *   - build_mechanics: the requirement names build-mechanics vocabulary that no
 *     verified fact uses (BUILD_MECHANICS_TERMS, the gate's own filter);
 *   - forbidden_claim: the requirement contains one of the route's forbidden
 *     claims as a whole phrase (the gate's own match);
 *   - internal_label: a required entity reads as its section's internal
 *     component name (contract stage only: the blueprint has no components).
 *
 * The rules themselves are not changed or relaxed here; only requirements
 * that contradict them are refused.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  isInternalComponentLabel,
  type PageContentContractRoute,
  type SEOContentBlueprintRoute,
  type VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";
import { containsWholeWord, stripVerifiedUrls, verifiedUrlHosts } from "./claim-grounding.js";
import {
  contentWords,
  sectionLabelIds,
  ungroundedMechanicsTerms,
  ungroundedMechanicsTermsForFacts,
} from "./content-duplication.js";

/** The copy rule a requirement contradicts. */
export type RequirementRule = "build_mechanics" | "forbidden_claim" | "internal_label";

/** One requirement that no copy can satisfy without breaking a copy rule. */
export interface RequirementConflict {
  route_id: string;
  /** Where the requirement lives, e.g. `requirements[contact-honesty].required_entities[0]`. */
  location: string;
  /** The requirement phrase as written. */
  requirement: string;
  rule: RequirementRule;
  /** The term, claim or label the requirement contradicts. */
  conflicts_with: string;
}

const RULE_TEXT: Record<RequirementRule, string> = {
  build_mechanics: "the build-mechanics copy rule (BUILD_MECHANICS_IN_COPY) forbids",
  forbidden_claim: "the route's forbidden-claim rule forbids",
  internal_label: "the internal-label rule (INTERNAL_LABEL) forbids",
};

/** One line naming the route, the requirement and the rule it contradicts. */
export function describeRequirementConflict(conflict: RequirementConflict): string {
  return (
    `route "${conflict.route_id}" ${conflict.location} requires "${conflict.requirement}", ` +
    `which ${RULE_TEXT[conflict.rule]} ("${conflict.conflicts_with}")`
  );
}

/** What a requirement phrase is checked against. */
interface CopyRules {
  mechanicsTerms: readonly string[];
  verifiedHosts: ReadonlySet<string>;
  forbiddenClaims: readonly string[];
}

const lower = (value: string): string => value.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The build-mechanics term a phrase names, as the gate reads copy: whole
 * words, verified URLs removed. The plural counts too ("webhooks"): a
 * requirement for the term family is builder vocabulary either way, and a
 * topic's stemmed token would otherwise demand the singular.
 */
function mechanicsTermIn(phrase: string, rules: CopyRules): string | undefined {
  const words = new Set(contentWords(stripVerifiedUrls(phrase, rules.verifiedHosts)));
  return rules.mechanicsTerms.find((term) => words.has(term) || words.has(`${term}s`));
}

/** The forbidden claim a phrase contains as a whole phrase, as the gate matches it. */
function forbiddenClaimIn(phrase: string, rules: CopyRules): string | undefined {
  const text = lower(phrase);
  return rules.forbiddenClaims.find((claim) => {
    const normalized = lower(claim);
    return normalized.length > 0 && containsWholeWord(text, normalized);
  });
}

function phraseConflicts(
  routeId: string,
  location: string,
  phrase: string,
  rules: CopyRules,
): RequirementConflict[] {
  const conflicts: RequirementConflict[] = [];
  const term = mechanicsTermIn(phrase, rules);
  if (term !== undefined) {
    conflicts.push({
      route_id: routeId,
      location,
      requirement: phrase,
      rule: "build_mechanics",
      conflicts_with: term,
    });
  }
  const claim = forbiddenClaimIn(phrase, rules);
  if (claim !== undefined) {
    conflicts.push({
      route_id: routeId,
      location,
      requirement: phrase,
      rule: "forbidden_claim",
      conflicts_with: claim,
    });
  }
  return conflicts;
}

/* ── Blueprint stage ─────────────────────────────────────────────────────────── */

/**
 * Every copy-facing requirement of one blueprint route that contradicts a copy
 * rule. Copy-facing: target entities, and each requirement's entities, topics
 * and proof. Acceptance tests and forbidden claims are not copy requirements.
 */
export function blueprintRequirementConflicts(
  route: SEOContentBlueprintRoute,
  facts: VerifiedBusinessFact[],
): RequirementConflict[] {
  const rules: CopyRules = {
    mechanicsTerms: ungroundedMechanicsTermsForFacts(facts),
    verifiedHosts: verifiedUrlHosts(facts),
    forbiddenClaims: route.forbidden_claims,
  };
  const conflicts: RequirementConflict[] = [];
  route.targets.entities.forEach((entity, index) => {
    conflicts.push(...phraseConflicts(route.route_id, `targets.entities[${index}]`, entity, rules));
  });
  for (const requirement of route.requirements) {
    const at = `requirements[${requirement.requirement_id}]`;
    const fields = [
      ["required_entities", requirement.required_entities],
      ["required_topics", requirement.required_topics],
      ["proof_needed", requirement.proof_needed],
    ] as const;
    for (const [field, phrases] of fields) {
      phrases.forEach((phrase, index) => {
        conflicts.push(
          ...phraseConflicts(route.route_id, `${at}.${field}[${index}]`, phrase, rules),
        );
      });
    }
  }
  return conflicts;
}

/** A blueprint route with its build-mechanics requirements removed. */
export interface BlueprintRouteResolution {
  route: SEOContentBlueprintRoute;
  /** One recorded warning per requirement phrase removed. */
  dropped: RequirementConflict[];
  /** Contradictions that cannot be dropped: the model must repair them. */
  unresolved: RequirementConflict[];
}

/**
 * Resolve one blueprint route's contradictions, per rule:
 *
 *   - build_mechanics → DROPPED with a recorded warning. The phrase is builder
 *     vocabulary leaking from a page purpose (c8-live-2 "lead endpoint"); no
 *     copy may ever carry it, and the business meaning stays in the route's
 *     purpose, which the writer still receives as guidance. Dropping is
 *     deterministic and costs no call.
 *   - forbidden_claim → UNRESOLVED. The model's own strategy demands what it
 *     forbids on the same route; which side it meant is the model's call, so it
 *     goes back through the batch's one bounded repair, and a repair that still
 *     contradicts fails the batch typed.
 *
 * A phrase that is both is dropped (dropping removes the forbidden demand too).
 */
export function resolveBlueprintRoute(
  route: SEOContentBlueprintRoute,
  facts: VerifiedBusinessFact[],
): BlueprintRouteResolution {
  const conflicts = blueprintRequirementConflicts(route, facts);
  const dropLocations = new Set(
    conflicts
      .filter((conflict) => conflict.rule === "build_mechanics")
      .map((conflict) => conflict.location),
  );
  const keep = (location: string): boolean => !dropLocations.has(location);
  const resolved: SEOContentBlueprintRoute = {
    ...route,
    targets: {
      ...route.targets,
      entities: route.targets.entities.filter((_, index) => keep(`targets.entities[${index}]`)),
    },
    requirements: route.requirements.map((requirement) => {
      const at = `requirements[${requirement.requirement_id}]`;
      return {
        ...requirement,
        required_entities: requirement.required_entities.filter((_, index) =>
          keep(`${at}.required_entities[${index}]`),
        ),
        required_topics: requirement.required_topics.filter((_, index) =>
          keep(`${at}.required_topics[${index}]`),
        ),
        proof_needed: requirement.proof_needed.filter((_, index) =>
          keep(`${at}.proof_needed[${index}]`),
        ),
      };
    }),
  };
  return {
    route: resolved,
    dropped: conflicts.filter((conflict) => conflict.rule === "build_mechanics"),
    unresolved: conflicts.filter(
      (conflict) => conflict.rule !== "build_mechanics" && !dropLocations.has(conflict.location),
    ),
  };
}

/* ── Contract stage (structured-content intake) ─────────────────────────────── */

/**
 * Every requirement of one page-content contract route that contradicts a copy
 * rule SEO-Bot enforces on that route: section entities, topics and proof
 * requirements against build mechanics and forbidden claims, and section
 * entities against the section's own internal component label.
 */
export function contractRequirementConflicts(
  contractRoute: PageContentContractRoute,
): RequirementConflict[] {
  const rules: CopyRules = {
    mechanicsTerms: ungroundedMechanicsTerms(contractRoute),
    verifiedHosts: verifiedUrlHosts(contractRoute.business_facts),
    forbiddenClaims: contractRoute.forbidden_claims,
  };
  const labelIds = sectionLabelIds(contractRoute);
  const conflicts: RequirementConflict[] = [];
  for (const section of contractRoute.sections) {
    const at = `sections.${section.section_id}`;
    const { entities, topics } = section.content_requirements;
    const fields = [
      ["content_requirements.entities", entities],
      ["content_requirements.topics", topics],
      ["proof_requirements", section.proof_requirements ?? []],
    ] as const;
    for (const [field, phrases] of fields) {
      phrases.forEach((phrase, index) => {
        conflicts.push(
          ...phraseConflicts(contractRoute.route_id, `${at}.${field}[${index}]`, phrase, rules),
        );
      });
    }
    const own = labelIds.get(section.section_id) ?? [section.section_id];
    entities.forEach((entity, index) => {
      if (isInternalComponentLabel(entity, own)) {
        conflicts.push({
          route_id: contractRoute.route_id,
          location: `${at}.content_requirements.entities[${index}]`,
          requirement: entity,
          rule: "internal_label",
          conflicts_with: section.component_class,
        });
      }
    });
  }
  return conflicts;
}
