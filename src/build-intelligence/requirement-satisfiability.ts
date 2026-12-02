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
 *   - forbidden_claim: satisfying the requirement would put one of the route's
 *     forbidden claims into the copy (the gate's own whole-phrase match). That
 *     depends on how the requirement's field is enforced (see Enforcement);
 *     merely mentioning a claim, e.g. to prohibit it, is not a contradiction;
 *
 * Not checked: the internal-label rule (INTERNAL_LABEL). Live run c9-live-4
 * (2026-12-01) was refused before any content call because "/" required the
 * entity "CRM Transformation" in the section whose component is
 * crm_transformation: a false contradiction. INTERNAL_LABEL rejects a copy
 * UNIT whose whole text IS the section's component name, and only an eyebrow
 * or a short non-heading unit (content-duplication.ts internalLabelFindings);
 * coverage reads the route's whole text for entities and topics (title,
 * headings, paragraphs, list items, FAQ) and the section's prose for proof.
 * Any phrase can therefore be carried by a sentence or a heading, which
 * INTERNAL_LABEL never rejects, so no requirement field can contradict that
 * rule, and the branch that claimed one is removed (LIVE-F-4). The rule on
 * copy is unchanged.
 *
 * Enforcement — what each requirement field obliges the copy to contain
 * (claim-grounding.ts checkRequiredCoverage, structured-content.ts
 * sectionInstructions):
 *
 *   - LITERAL: required_entities → contract content_requirements.entities, the
 *     whole phrase, verbatim. targets.entities → contract search_context.entities
 *     is checked on no copy today; it is held to the literal standard because
 *     the output contract describes entities as phrases (#193 behaviour kept).
 *   - TOKENS: required_topics → contract content_requirements.topics (each
 *     significant token anywhere in the route). The phrase, its word order and
 *     any negation never reach the copy.
 *   - GUIDANCE: proof_needed → contract proof_requirements. A proof obligation
 *     asks for supporting evidence or applicable proof; it is not a demand for
 *     customer-facing words. "explain the process without claiming a live demo"
 *     must not oblige the writer to print "live demo", so it creates no lexical
 *     contradiction here. The semantic judge assesses the evidence; a bare
 *     proof phrase is never a deterministic copy requirement.
 *
 * Live run c8-live-3 (2026-12-01) failed because the forbidden-claim branch
 * matched the claim inside TOKENS phrases that prohibit it ("description of the
 * transformation steps without claiming a live demo", "no live demo claim"
 * against the claim "live demo"). Tokens can be written apart, so a TOKENS
 * phrase forces a forbidden claim only when the claim is one word whose token
 * the phrase requires. build_mechanics terms are single words, and the writer
 * is told to use each token as written, so "do not mention the lead endpoint"
 * as a topic still demands "endpoint": that branch is unchanged.
 *
 * The rules themselves are not changed or relaxed here; only requirements
 * that contradict them are refused.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type {
  PageContentContractRoute,
  SEOContentBlueprintRoute,
  VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";
import {
  containsForbiddenClaim,
  containsWholeWord,
  isNamedInFacts,
  significantTokens,
  verifiedUrlHosts,
} from "./claim-grounding.js";
import {
  mechanicsTermsInText,
  ungroundedMechanicsTerms,
  ungroundedMechanicsTermsForFacts,
} from "./content-duplication.js";

/** The copy rule a requirement contradicts. */
export type RequirementRule = "build_mechanics" | "forbidden_claim" | "forbidden_claim_words";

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
  forbidden_claim_words:
    "names every word of a claim the route's forbidden-claim rule forbids in copy (matched whole, regardless of negation), so copy that covers it risks the claim",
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
 * The build-mechanics term satisfying a phrase would put into the copy, read
 * by the copy rule's own function (BUILD_MECHANICS_IN_COPY,
 * mechanicsTermsInText: whole words, verified URLs removed, the exact term):
 *
 *   - literal (entities): the copy carries the phrase verbatim, so the
 *     phrase's own words are read. A plural ("webhooks") fails the copy rule
 *     as its singular does (D20).
 *   - tokens (topics): the writer is given the phrase's STEMMED
 *     significant tokens and told to use them as written
 *     (structured-content.ts sectionInstructions), so those tokens are read.
 *     "lead endpoints" gives the writer "endpoint", which the rule rejects, so
 *     it is refused exactly as "lead endpoint" is (LIVE-F-4, CTO remediation).

 */
function mechanicsTermIn(
  phrase: string,
  enforcement: RequirementEnforcement,
  rules: CopyRules,
): string | undefined {
  const tokens = significantTokens(phrase);
  const text = enforcement === "literal" || tokens.length === 0 ? phrase : tokens.join(" ");
  return mechanicsTermsInText(text, rules.mechanicsTerms, rules.verifiedHosts)[0];
}

/**
 * How the copy is held to a requirement field (see Enforcement above):
 * `literal` fields must appear verbatim; `tokens` fields only oblige each
 * significant token of the phrase to appear; `guidance` fields are proof
 * instructions that the copy is never required to echo.
 */
export type RequirementEnforcement = "literal" | "tokens" | "guidance";

/** The words of a phrase, as the copy gate splits it for a whole-word match. */
const words = (value: string): string[] =>
  lower(value)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * The forbidden claim satisfying `phrase` would put into the copy, as the gate
 * matches copy (whole phrase, negation-blind):
 *
 *   - literal: the copy carries the phrase itself, so any claim the phrase
 *     contains is in the copy;
 *   - tokens: the copy carries each significant token, in any order and apart,
 *     so only a one-word claim whose token the phrase requires is forced. A
 *     multi-word claim, or a claim the phrase only names among stopwords, can
 *     always be avoided.
 */
function forbiddenClaimIn(
  phrase: string,
  enforcement: RequirementEnforcement,
  rules: CopyRules,
): string | undefined {
  const required = significantTokens(phrase);
  if (enforcement === "literal" || required.length === 0) {
    const text = lower(phrase);
    return rules.forbiddenClaims.find((claim) => {
      const normalized = lower(claim);
      return normalized.length > 0 && containsWholeWord(text, normalized);
    });
  }
  const tokens = new Set(required);
  return rules.forbiddenClaims.find((claim) => {
    const claimWords = words(claim);
    if (claimWords.length !== 1) return false;
    const claimTokens = significantTokens(claim);
    // Forced only when the token the copy must carry IS the claim word: the
    // copy gate matches the claim as a whole word, so a stemmed token such as
    // "guarante" (claim "guaranteed") is met by "guarantee", which the gate
    // never flags (AUD2-S4a). An uninflected claim ("free") stays forced.
    return (
      claimTokens.length === 1 && tokens.has(claimTokens[0]) && claimTokens[0] === claimWords[0]
    );
  });
}

/**
 * Blueprint stage only (CTO ruling, LIVE-F-2): the forbidden claim whose every
 * significant word the phrase names. Copy written to cover the phrase's words
 * naturally says the claim, in either sense ("... without claiming a live
 * demo", "live demo availability"), and the copy gate matches the claim whole
 * and regardless of negation, so the phrase cannot be met without risking a
 * failure after the content call is paid for. Any field, any order.
 *
 * Not counted: a claim with no significant word (only the literal match can
 * reach it), and a snake_case identifier ("guaranteed_roi"), which the copy
 * gate matches only with its underscores, so no prose word list can say it.
 */
function claimWordsIn(phrase: string, rules: CopyRules): string | undefined {
  const tokens = new Set(significantTokens(phrase));
  return rules.forbiddenClaims.find((claim) => {
    if (claim.includes("_")) return false;
    const claimTokens = significantTokens(claim);
    return claimTokens.length > 0 && claimTokens.every((token) => tokens.has(token));
  });
}

/** Which stage judges the phrase: the blueprint can drop, the contract cannot. */
type Stage = "blueprint" | "contract";

function phraseConflicts(
  routeId: string,
  location: string,
  phrase: string,
  enforcement: RequirementEnforcement,
  rules: CopyRules,
  stage: Stage,
): RequirementConflict[] {
  // A proof obligation is guidance, not a lexical demand: the writer may meet
  // it with evidence or honest methodology, and need not print its words.
  if (enforcement === "guidance") return [];
  const conflicts: RequirementConflict[] = [];
  const term = mechanicsTermIn(phrase, enforcement, rules);
  if (term !== undefined) {
    conflicts.push({
      route_id: routeId,
      location,
      requirement: phrase,
      rule: "build_mechanics",
      conflicts_with: term,
    });
  }
  // The contract stage keeps #194's contradiction test (literal phrase, or a
  // one-word claim a token field forces). The blueprint stage refuses only a
  // literal demand for the claim as a contradiction (the model repairs it) and
  // drops every other phrase that names all of a claim's words.
  const literalOnly = stage === "blueprint" && enforcement === "tokens";
  const claim =
    literalOnly && significantTokens(phrase).length > 0
      ? undefined
      : forbiddenClaimIn(phrase, enforcement, rules);
  if (claim !== undefined) {
    conflicts.push({
      route_id: routeId,
      location,
      requirement: phrase,
      rule: "forbidden_claim",
      conflicts_with: claim,
    });
    return conflicts;
  }
  const named = stage === "blueprint" ? claimWordsIn(phrase, rules) : undefined;
  if (named !== undefined) {
    conflicts.push({
      route_id: routeId,
      location,
      requirement: phrase,
      rule: "forbidden_claim_words",
      conflicts_with: named,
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
  /**
   * Forbidden claims the request carries beside the route's own
   * (`seo_config.forbidden_claims`): the contract stage checks the route's
   * claims together with the site's guardrail claims, so the blueprint stage
   * checks the same union whenever the requester sends it.
   */
  requestForbiddenClaims: readonly string[] = [],
): RequirementConflict[] {
  const rules: CopyRules = {
    mechanicsTerms: ungroundedMechanicsTermsForFacts(facts),
    verifiedHosts: verifiedUrlHosts(facts),
    forbiddenClaims: [...new Set([...route.forbidden_claims, ...requestForbiddenClaims])],
  };
  const conflicts: RequirementConflict[] = [];
  route.targets.entities.forEach((entity, index) => {
    conflicts.push(
      ...phraseConflicts(
        route.route_id,
        `targets.entities[${index}]`,
        entity,
        "literal",
        rules,
        "blueprint",
      ),
    );
  });
  // Target topics reach the writer inside contract_route (search_context.topics)
  // though no gate checks them on copy; a reclassified target entity lands here
  // (LIVE-F-11). Judged as topics: stemmed tokens, so "lead endpoint" is caught.
  route.targets.topics.forEach((topic, index) => {
    conflicts.push(
      ...phraseConflicts(
        route.route_id,
        `targets.topics[${index}]`,
        topic,
        "tokens",
        rules,
        "blueprint",
      ),
    );
  });
  for (const requirement of route.requirements) {
    const at = `requirements[${requirement.requirement_id}]`;
    const fields = [
      ["required_entities", requirement.required_entities, "literal"],
      ["required_topics", requirement.required_topics, "tokens"],
      ["proof_needed", requirement.proof_needed, "guidance"],
    ] as const;
    for (const [field, phrases, enforcement] of fields) {
      phrases.forEach((phrase, index) => {
        conflicts.push(
          ...phraseConflicts(
            route.route_id,
            `${at}.${field}[${index}]`,
            phrase,
            enforcement,
            rules,
            "blueprint",
          ),
        );
      });
    }
  }
  return conflicts;
}

/** Rules whose requirements the blueprint stage drops instead of repairing. */
const DROPPED_RULES: ReadonlySet<RequirementRule> = new Set([
  "build_mechanics",
  "forbidden_claim_words",
]);

/** A blueprint route with its unsatisfiable requirements removed. */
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
 *   - forbidden_claim_words → DROPPED with a recorded warning (CTO ruling,
 *     LIVE-F-2). The phrase names every word of a forbidden claim, whether it
 *     demands or prohibits it; copy that covers it risks the claim, which the
 *     gate matches whole and regardless of negation. The prohibition is kept
 *     where it belongs: the claim is in the route's forbidden_claims (added
 *     there when it came from the request).
 *   - forbidden_claim → UNRESOLVED. A literal requirement (an entity, or a
 *     proof with no significant word) that carries the claim as a whole phrase:
 *     the model's own strategy demands what it forbids on the same route;
 *     which side it meant is the model's call, so it goes back through the
 *     batch's one bounded repair, and a repair that still contradicts fails the
 *     batch typed.
 *
 * A phrase that is both is dropped (dropping removes the forbidden demand too).
 */
export function resolveBlueprintRoute(
  route: SEOContentBlueprintRoute,
  facts: VerifiedBusinessFact[],
  requestForbiddenClaims: readonly string[] = [],
): BlueprintRouteResolution {
  const conflicts = blueprintRequirementConflicts(route, facts, requestForbiddenClaims);
  const dropped = conflicts.filter((conflict) => DROPPED_RULES.has(conflict.rule));
  const dropLocations = new Set(dropped.map((conflict) => conflict.location));
  const carriedClaims = dropped
    .filter((conflict) => conflict.rule === "forbidden_claim_words")
    .map((conflict) => conflict.conflicts_with)
    .filter((claim) => !route.forbidden_claims.includes(claim));
  const keep = (location: string): boolean => !dropLocations.has(location);
  const resolved: SEOContentBlueprintRoute = {
    ...route,
    forbidden_claims:
      carriedClaims.length > 0
        ? [...route.forbidden_claims, ...new Set(carriedClaims)]
        : route.forbidden_claims,
    targets: {
      ...route.targets,
      entities: route.targets.entities.filter((_, index) => keep(`targets.entities[${index}]`)),
      topics: route.targets.topics.filter((_, index) => keep(`targets.topics[${index}]`)),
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
    dropped,
    unresolved: conflicts.filter(
      (conflict) => !DROPPED_RULES.has(conflict.rule) && !dropLocations.has(conflict.location),
    ),
  };
}

/* ── Forbidden claims inside the client's own facts ────────────────────────── */

/** A route forbidden claim that one of the request's verified facts states whole. */
export interface ForbiddenClaimInFact {
  route_id: string;
  claim: string;
  fact_id: string;
}

/**
 * Every forbidden claim of a blueprint route that a verified fact value
 * contains whole, as the copy gate matches it (LIVE-F-3 ruling 1). The
 * client's fact wins: the writer may restate it verbatim (Campaign 8 D14),
 * and the copy gate exempts that restatement and nothing else. The claim is
 * NOT removed: it stays in force for every model-written sentence. Nothing
 * here is a contradiction or a repair; the caller records one warning each.
 *
 * A claim found inside the route's PURPOSE is not reported: the purpose is the
 * builder's instruction the prohibition comes from, and it is never copy.
 */
export function forbiddenClaimsInFacts(
  route: SEOContentBlueprintRoute,
  facts: readonly VerifiedBusinessFact[],
  requestForbiddenClaims: readonly string[] = [],
): ForbiddenClaimInFact[] {
  const claims = [...new Set([...route.forbidden_claims, ...requestForbiddenClaims])];
  const found: ForbiddenClaimInFact[] = [];
  for (const claim of claims) {
    for (const fact of facts) {
      const values = Array.isArray(fact.value) ? fact.value : [fact.value];
      const states = values.some(
        (value) => typeof value === "string" && containsForbiddenClaim(value, claim),
      );
      if (states) found.push({ route_id: route.route_id, claim, fact_id: fact.fact_id });
    }
  }
  return found;
}

/** One line naming the route, the claim and the fact that states it. */
export function describeForbiddenClaimInFact(entry: ForbiddenClaimInFact): string {
  return (
    `route "${entry.route_id}" forbids "${entry.claim}", which verified fact "${entry.fact_id}" ` +
    "states whole; the claim stays in force for model-written copy, and the writer may restate " +
    "that fact verbatim"
  );
}

/* ── Composed entities are topics (LIVE-F-9) ───────────────────────────────── */

/**
 * One entity the blueprint model composed and no verified fact names: moved to
 * the topic field, or, when it has no word a topic could be covered by, kept
 * a literal entity.
 */
export interface ReclassifiedEntity {
  route_id: string;
  /** Where the entity was, e.g. `requirements[crm-trust].required_entities[0]`. */
  location: string;
  /** Where it now is, e.g. `requirements[crm-trust].required_topics`; null when kept literal. */
  moved_to: string | null;
  phrase: string;
}

/** One line naming the route, the phrase, where it went and why. */
export function describeReclassifiedEntity(entry: ReclassifiedEntity): string {
  const subject =
    `route "${entry.route_id}" ${entry.location} "${entry.phrase}" is not named in the ` +
    "verified facts (business name, services, offers, stages, products)";
  return entry.moved_to === null
    ? `${subject}, but it has no word a topic is covered by (every word is three letters or ` +
        "fewer, or a stopword), so it stays a literal entity"
    : `${subject}, so it is covered as a topic, by its words, in ${entry.moved_to}`;
}

/**
 * A literal-match entity is only meaningful for a NAMED thing (CTO ruling,
 * LIVE-F-9). c9-live-7: the blueprint model turned the spec identifier
 * transparent_security_scope into the required entity "security scope"; the
 * copy covered the idea ("scope security considerations per engagement") and
 * failed literal coverage after its one repair. Every entity that no verified
 * fact names (isNamedInFacts) is moved to its requirement's topics (target
 * entities to target topics), where coverage is by its significant words.
 * Nothing is dropped: the page must still cover it, and the satisfiability
 * checks then judge it as a topic. Named entities stay literal, and so does a
 * composed phrase with no significant token, which a topic could not cover.
 *
 * "Named" is judged against every verified fact the REQUEST carries, not only
 * the route's own: a business name, service line or offer is named site-wide,
 * so a route need not carry the fact to name it (CTO note, LIVE-F-11).
 */
export function reclassifyComposedEntities(
  route: SEOContentBlueprintRoute,
  facts: readonly VerifiedBusinessFact[],
): { route: SEOContentBlueprintRoute; reclassified: ReclassifiedEntity[] } {
  const reclassified: ReclassifiedEntity[] = [];
  const split = (
    phrases: readonly string[],
    at: string,
    movedTo: string,
  ): { named: string[]; composed: string[] } => {
    const named: string[] = [];
    const composed: string[] = [];
    phrases.forEach((phrase, index) => {
      if (isNamedInFacts(phrase, facts)) {
        named.push(phrase);
        return;
      }
      // A topic is covered by its significant tokens, and the coverage check
      // skips a topic with none, so "3D CRM" as a topic would cover nothing.
      // It stays literal: covered as written, as today (LIVE-F-11).
      const keepLiteral = significantTokens(phrase).length === 0;
      if (keepLiteral) named.push(phrase);
      else composed.push(phrase);
      reclassified.push({
        route_id: route.route_id,
        location: `${at}[${index}]`,
        moved_to: keepLiteral ? null : movedTo,
        phrase,
      });
    });
    return { named, composed };
  };
  const withTopics = (topics: readonly string[], added: readonly string[]): string[] => [
    ...topics,
    ...added.filter((phrase) => !topics.includes(phrase)),
  ];
  const targets = split(route.targets.entities, "targets.entities", "targets.topics");
  const requirements = route.requirements.map((requirement) => {
    const at = `requirements[${requirement.requirement_id}]`;
    const entities = split(
      requirement.required_entities,
      `${at}.required_entities`,
      `${at}.required_topics`,
    );
    return {
      ...requirement,
      required_entities: entities.named,
      required_topics: withTopics(requirement.required_topics, entities.composed),
    };
  });
  return {
    route: {
      ...route,
      targets: {
        ...route.targets,
        entities: targets.named,
        topics: withTopics(route.targets.topics, targets.composed),
      },
      requirements,
    },
    reclassified,
  };
}

/* ── Contract stage (structured-content intake) ─────────────────────────────── */

/**
 * Every requirement of one page-content contract route that contradicts a copy
 * rule SEO-Bot enforces on that route: section entities and topics against
 * build mechanics and forbidden claims. Proof requirements are guidance, not
 * lexical demands, so they are not checked here. A section's own component
 * name is not checked: prose can always carry it (see the header).
 */
export function contractRequirementConflicts(
  contractRoute: PageContentContractRoute,
): RequirementConflict[] {
  const rules: CopyRules = {
    mechanicsTerms: ungroundedMechanicsTerms(contractRoute),
    verifiedHosts: verifiedUrlHosts(contractRoute.business_facts),
    forbiddenClaims: contractRoute.forbidden_claims,
  };
  const conflicts: RequirementConflict[] = [];
  for (const section of contractRoute.sections) {
    const at = `sections.${section.section_id}`;
    const { entities, topics } = section.content_requirements;
    const fields = [
      ["content_requirements.entities", entities, "literal"],
      ["content_requirements.topics", topics, "tokens"],
      ["proof_requirements", section.proof_requirements ?? [], "guidance"],
    ] as const;
    for (const [field, phrases, enforcement] of fields) {
      phrases.forEach((phrase, index) => {
        conflicts.push(
          ...phraseConflicts(
            contractRoute.route_id,
            `${at}.${field}[${index}]`,
            phrase,
            enforcement,
            rules,
            "contract",
          ),
        );
      });
    }
  }
  return conflicts;
}
