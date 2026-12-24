import { createHash } from "node:crypto";
import type { PageContentQualityRules } from "./content-rules.js";
import { canonicalJson } from "./handoff.js";
import type { ContextualLink, LinkPlacement } from "./internal-links.js";

export const WEBSITE_INTELLIGENCE_PROTOCOL = "l9.website-intelligence" as const;
export const WEBSITE_INTELLIGENCE_PROTOCOL_VERSION = "1.0" as const;

export const WEBSITE_INTELLIGENCE_SCHEMAS = {
  competitiveLandscape: "l9://website-intelligence/competitive-landscape/v1",
  websiteBuildBlueprint: "l9://website-intelligence/website-build-blueprint/v2",
  seoContentBlueprint: "l9://website-intelligence/seo-content-blueprint/v1",
  pageContentContract: "l9://website-intelligence/page-content-contract/v1",
  structuredContentPackage: "l9://website-intelligence/structured-content-package/v1",
} as const;

/**
 * Explicit record that the domain spec did not request market research.
 * It is not a competitive landscape and must not be sealed as one.
 */
export const FIRST_PARTY_AUTHORITY_SCHEMA =
  "l9.website-intelligence.first-party-authority/v1" as const;

export type IntelligenceArtifactType =
  | "competitive_landscape"
  | "website_build_blueprint"
  | "seo_content_blueprint"
  | "page_content_contract"
  | "structured_content_package";

export type IntelligenceProducer = "Website-Bot" | "SEO-Bot";

export type ContentSlot =
  | "primary_offer"
  | "service_overview"
  | "differentiation"
  | "trust"
  | "process"
  | "project_proof"
  | "local_relevance"
  | "objection_handling"
  | "faq"
  | "conversion"
  | "metadata";

export interface ArtifactRef {
  artifact_type: IntelligenceArtifactType;
  artifact_id: string;
  payload_digest: string;
}

/**
 * First-party market authority. `donor_count` is fixed at 0: this record
 * exists only when no donor cohort was requested, purchased, or crawled.
 */
export interface FirstPartyAuthorityRecord {
  schema: typeof FIRST_PARTY_AUTHORITY_SCHEMA;
  market_research: "not_requested";
  /** sha256 hex digest of the canonical domain spec that authorized the build. */
  domain_spec_digest: string;
  donor_count: 0;
}

export interface IntelligenceArtifact<TType extends IntelligenceArtifactType, TPayload> {
  protocol: typeof WEBSITE_INTELLIGENCE_PROTOCOL;
  protocol_version: typeof WEBSITE_INTELLIGENCE_PROTOCOL_VERSION;
  artifact_type: TType;
  /**
   * Content-addressed identity:
   * `${artifact_type}:${payload_digest}`
   */
  artifact_id: string;
  client_id: string;
  build_id: string;
  producer: {
    repo: IntelligenceProducer;
    version: string;
  };
  produced_at: string;
  /**
   * Semantic upstream dependencies.
   * Sorted during sealing to keep identity deterministic.
   */
  input_refs: ArtifactRef[];
  payload: TPayload;
  integrity: {
    algorithm: "sha256";
    payload_digest: string;
  };
}

/* ------------------------------------------------------------------ */
/* CompetitiveLandscape research context (1.8.0, additive)            */
/* ------------------------------------------------------------------ */

export const RESEARCH_CONTEXT_SCHEMA = "l9.research-context/v1" as const;

/**
 * How the client serves its market. It is declared by the caller and never
 * inferred from the market niche string.
 *
 * `state_based` (1.11.0): the client serves whole states, as a licensed insurer
 * does. The place matters to a search for it, but it is neither a contractor nor
 * "near me", so those query expansions run only for `local` and `regional`.
 */
export const SERVICE_AREA_MODELS = [
  "local",
  "regional",
  "state_based",
  "national",
  "remote_first",
] as const;

export type ServiceAreaModel = (typeof SERVICE_AREA_MODELS)[number];

/**
 * Optional competitive-landscape request field. When present, research seeds
 * derive from the client's offers, audience and route purposes instead of a
 * caller-supplied keyword list; navigation labels are never searched.
 *
 * Absent `service_area_model`: only intent-neutral expansions run, and the
 * provenance records the model as `unknown`.
 */
export interface CompetitiveLandscapeResearchContext {
  schema: typeof RESEARCH_CONTEXT_SCHEMA;
  /** 1..20 offers, in the client's own words. */
  offers: string[];
  /** 0..10 audience descriptions. */
  audience: string[];
  /** 0..50 verified business facts. */
  business_facts: Array<{ key: string; value: string }>;
  /**
   * The site's routes. `label` is the navigation label; it is used only to
   * reject seeds that merely repeat it, never as a research query.
   */
  routes: Array<{ route_id: string; purpose: string; label?: string }>;
  service_area_model?: ServiceAreaModel;
}

/* ------------------------------------------------------------------ */
/* Observed SERP questions (1.8.0, additive)                          */
/* ------------------------------------------------------------------ */

export type ObservedQuestionKind = "people_also_ask" | "related_question" | "related_search";

/**
 * `observed`: at least one question was read from the provider.
 * `none_observed`: every query was read and none carried question items.
 * `provider_unavailable`: at least one query was not read, or the provider
 * did not report question evidence; this is never presented as observed.
 */
export type QuestionEvidenceStatus = "observed" | "none_observed" | "provider_unavailable";

export interface ObservedQuestion {
  question_id: string;
  text: string;
  kind: ObservedQuestionKind;
  /** The research query whose SERP carried the question. */
  query: string;
  source: "dataforseo";
  /** ISO-8601 capture time of that SERP. */
  captured_at: string;
}

export interface ObservedQuestionEvidenceItem extends ObservedQuestion {
  query_id: string;
}

export interface CompetitiveLandscapeQuestionEvidence {
  status: QuestionEvidenceStatus;
  items: ObservedQuestionEvidenceItem[];
}

/* ------------------------------------------------------------------ */
/* CompetitiveLandscape                                               */
/* ------------------------------------------------------------------ */
export interface CompetitiveLandscapeV1 {
  schema: typeof WEBSITE_INTELLIGENCE_SCHEMAS.competitiveLandscape;
  market: {
    niche: string;
    country: string;
    language: string;
    device: "desktop" | "mobile";
    location_name?: string;
  };
  query_portfolio: Array<{
    query_id: string;
    query: string;
    intent: "informational" | "commercial" | "transactional" | "local";
    weight: number;
  }>;
  observations: Array<{
    observation_id: string;
    query_id: string;
    rank: number;
    url: string;
    domain: string;
    observed_at: string;
    /**
     * Ranking truth is deterministic SERP evidence.
     * Additional sources require a protocol revision/extension.
     */
    source: "dataforseo";
  }>;
  domains: Array<{
    domain: string;
    aggregate_visibility: number;
    qualifying_query_ids: string[];
    observation_ids: string[];
  }>;
  selected_donors: Array<{
    domain: string;
    aggregate_visibility: number;
    observation_ids: string[];
  }>;
  exclusions: Array<{
    domain: string;
    reason:
      | "directory"
      | "social"
      | "marketplace"
      | "publisher"
      | "aggregator"
      | "irrelevant"
      | "operator_exclusion";
  }>;
  evidence_complete: boolean;
  /**
   * Measured LLM calls in the ranking/aggregation path. Must be 0: SERP ranking
   * truth is deterministic DataForSEO evidence (golden oracle:
   * competitive_landscape.ranking_llm_calls == 0).
   */
  ranking_llm_calls: 0;
  /**
   * Observed SERP questions (1.8.0). Absent on landscapes produced before
   * 1.8.0; a consumer treats absence as `provider_unavailable`.
   */
  question_evidence?: CompetitiveLandscapeQuestionEvidence;
}

/* ------------------------------------------------------------------ */
/* WebsiteBuildBlueprint (V2 — the single active blueprint contract)   */
/* ------------------------------------------------------------------ */

/**
 * Where an authoritative palette came from (ADR-0018 §6, WBV2-007).
 *
 * Observed source-site, donor-site, competitor-site and design-reference
 * palettes are NOT sources. A color becomes authoritative only through
 * explicit client intent or an explicit first-party design requirement.
 */
export type PaletteAuthoritySource = "client_vision" | "first_party_design_spec" | "none";

export interface PaletteAuthority {
  source: PaletteAuthoritySource;
  /**
   * Authoritative color tokens. Non-empty only when `source !== "none"`.
   * When the source is "none" downstream design resolution must ask rather
   * than inherit an observed palette.
   */
  tokens: Record<string, string>;
  /**
   * Abstract, explicitly non-authoritative characteristics distilled from
   * observed evidence — "dark-dominant", "high-contrast", "muted". Never a
   * concrete color value.
   */
  observed_characteristics: string[];
}

/**
 * Normalized design principles derived from accepted reference evidence and
 * client intent. Carries decisions, never raw expression (WBV2-004).
 */
export interface BlueprintDesignDirection {
  principles: string[];
  desired_attributes: string[];
  rejected_attributes: string[];
  reference_pattern_refs: string[];
  prohibited_transfers: string[];
  palette_authority: PaletteAuthority;
}

/**
 * Sufficient provenance to identify every authoritative semantic input used to
 * derive the blueprint (WBV2-009). A digest over a well-formed "not declared"
 * record is complete provenance; a placeholder or empty string is not.
 */
export interface BlueprintProvenance {
  /**
   * Market authority is exactly one of these two forms. A landscape ref is
   * present only when research was requested and a cohort was sealed. A
   * first-party record is present only when the spec did not request research.
   */
  competitive_landscape_ref?: ArtifactRef;
  first_party_authority?: FirstPartyAuthorityRecord;
  baseline_digest: string;
  client_vision_digest: string;
  design_reference_intelligence_digest: string;
  pattern_portfolio_digest: string;
}

/**
 * The single active website-build-blueprint contract (ADR-0018).
 *
 * DECISIONS + PROVENANCE — not raw evidence. Crawls, screenshots, reference
 * content, donor markup and complete client-vision source material stay with
 * their owning planes; the blueprint carries normalized decisions plus digests
 * and content-addressed refs proving where they came from.
 */
export interface WebsiteBuildBlueprintV2 {
  schema: typeof WEBSITE_INTELLIGENCE_SCHEMAS.websiteBuildBlueprint;
  build_intent: "REDESIGN_IMPROVE";
  provenance: BlueprintProvenance;
  strategy: {
    experience_attributes: string[];
    differentiation: string[];
    preserve: string[];
    evolve: string[];
    forbid: string[];
  };
  design_direction: BlueprintDesignDirection;
  content_guardrails: {
    forbidden_claims: string[];
  };
  conversion: {
    primary_action: string;
    secondary_actions: string[];
    persistent_mobile_action: boolean;
  };
  routes: WebsiteBlueprintRoute[];
  /**
   * Blueprint-owned visual requirement intent. The blueprint defines WHY and
   * WHERE imagery is needed; asset planning only selects WHICH eligible asset
   * satisfies each requirement (WBV2-010).
   */
  visual_requirements: VisualRequirement[];
  acceptance_tests: string[];
}

/* ------------------------------------------------------------------ */
/* Visual requirements (blueprint-owned imagery intent)               */
/* ------------------------------------------------------------------ */
export const VISUAL_ROLES = [
  "hero",
  "project_proof",
  "gallery",
  "service",
  "team",
  "trust",
  "process",
  "material",
  "background",
  "logo",
  "badge",
  "decorative",
] as const;
export type VisualRole = (typeof VISUAL_ROLES)[number];

export type VisualProvenance = "source" | "licensed" | "generated";

export interface VisualRequirement {
  requirement_id: string;
  /** Route the imagery serves; "global" for site-wide assets such as the logo. */
  route_id: string;
  /** Blueprint section the imagery belongs to; "global" for site-wide assets. */
  section_id: string;
  slot_id: string;
  role: VisualRole;
  required: boolean;
  min_count: number;
  /** Ordered asset-source preference; authorized source assets outrank generation. */
  preferred_provenance: VisualProvenance[];
  device_suitability: Array<"desktop" | "mobile">;
  composition_guidance?: string;
}

export interface WebsiteBlueprintRoute {
  route_id: string;
  path: string;
  purpose: string;
  sections: WebsiteBlueprintSection[];
}

export interface WebsiteBlueprintSection {
  section_id: string;
  /**
   * Abstract component class, not concrete donor markup.
   */
  component_class: string;
  objective: string;
  content_slots: ContentSlot[];
  pattern_refs: string[];
  proof_requirements: string[];
  conversion_action?: string;
  acceptance_tests?: string[];
}

/* ------------------------------------------------------------------ */
/* SEOContentBlueprint                                                */
/* ------------------------------------------------------------------ */
export type RequirementPlacement = "FIRST_MATCH" | "ALL_MATCHES";

export interface SEOContentBlueprintV1 {
  schema: typeof WEBSITE_INTELLIGENCE_SCHEMAS.seoContentBlueprint;
  /**
   * Same exclusive market authority as {@link BlueprintProvenance}. The SEO
   * blueprint cites the landscape it consumed, or the first-party record when
   * the request carried no landscape.
   */
  competitive_landscape_ref?: ArtifactRef;
  first_party_authority?: FirstPartyAuthorityRecord;
  /**
   * Deterministic blueprint generation batching. Routes are produced in groups
   * of `batch_size`; `batch_count` = ceil(route_count / batch_size). The golden
   * oracle pins batch_size=4 and batch_count=8 for 29 routes.
   */
  batch_size: number;
  batch_count: number;
  routes: SEOContentBlueprintRoute[];
  /**
   * Status of the observed-question evidence this blueprint consumed (1.8.0).
   * Present when the consumed landscape carried `question_evidence`.
   */
  question_evidence_status?: QuestionEvidenceStatus;
}

export interface SEOContentBlueprintRoute {
  route_id: string;
  path: string;
  search_intent: {
    primary: string;
    secondary: string[];
    journey_stage: "informational" | "commercial" | "transactional";
  };
  targets: {
    primary_query: string;
    supporting_queries: string[];
    topics: string[];
    entities: string[];
  };
  requirements: SEOContentRequirement[];
  competitive_gaps: Array<{
    gap_id: string;
    description: string;
    donor_domains: string[];
    opportunity: string;
  }>;
  internal_links: Array<{
    target_route_id: string;
    purpose: string;
    /** 1.12.0, additive: where the link belongs. Absent when the requester stated no placements. */
    placement?: LinkPlacement;
  }>;
  aeo_geo: {
    answer_targets: string[];
    schema_requirements: string[];
  };
  metadata: {
    title_requirements: string[];
    description_requirements: string[];
  };
  forbidden_claims: string[];
  acceptance_tests: string[];
}

export interface SEOContentRequirement {
  requirement_id: string;
  target_slots: ContentSlot[];
  placement: RequirementPlacement;
  required_topics: string[];
  required_entities: string[];
  /** Inferred questions written by the blueprint model. */
  questions: string[];
  /**
   * Questions observed on the SERP for this route's queries (1.8.0). Kept
   * apart from the inferred `questions`; never merged into them.
   */
  observed_questions?: ObservedQuestion[];
  proof_needed: string[];
  required: boolean;
}

/* ------------------------------------------------------------------ */
/* Verified business facts                                            */
/* ------------------------------------------------------------------ */
export type VerifiedFactValue = string | number | boolean | string[];

export interface VerifiedBusinessFact {
  fact_id: string;
  key: string;
  value: VerifiedFactValue;
  verified: true;
  source_refs: string[];
  /**
   * Omitted means globally applicable.
   */
  route_ids?: string[];
  /**
   * Omitted means the fact can support any appropriate slot.
   */
  target_slots?: ContentSlot[];
}

/* ------------------------------------------------------------------ */
/* PageContentContract                                                */
/* ------------------------------------------------------------------ */
/**
 * A required SEO content requirement the page-content contract compiler could
 * not place because its route presents none of the requirement's target slots.
 * It is reported, not thrown: the route's other requirements still compile.
 */
export interface UnplaceableRequirement {
  route_id: string;
  requirement_id: string;
  /** The requirement's target slots, none of which the route can present. */
  target_slots: ContentSlot[];
  /** The slots the route can present, for the reader of the report. */
  available_slots: ContentSlot[];
}

export interface PageContentContractV1 {
  schema: typeof WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract;
  compiler: {
    name: "website-content-contract-compiler";
    version: string;
    warnings: string[];
    /**
     * Required requirements aimed only at slots their route cannot present.
     * Omitted when there are none, so a contract with every requirement
     * placed keeps the payload (and digest) it always had.
     */
    unplaceable_requirements?: UnplaceableRequirement[];
  };
  inputs: {
    website_build_blueprint: ArtifactRef;
    seo_content_blueprint: ArtifactRef;
    business_facts_digest: string;
  };
  routes: PageContentContractRoute[];
  /**
   * Presentation and quality rules that apply to each route and section,
   * keyed by route_id and section_id (content-rules.ts). Compiled by
   * Website-Bot from the shared rule set; optional so a contract compiled
   * before the rules existed still parses.
   */
  quality_rules?: PageContentQualityRules;
}

export interface PageContentContractRoute {
  route_id: string;
  path: string;
  purpose: string;
  search_context: {
    primary_intent: string;
    secondary_intents: string[];
    primary_query: string;
    supporting_queries: string[];
    topics: string[];
    entities: string[];
  };
  metadata_requirements: {
    title: string[];
    description: string[];
  };
  business_facts: VerifiedBusinessFact[];
  sections: PageContentContractSection[];
  internal_link_requirements: Array<{
    target_route_id: string;
    purpose: string;
    /** 1.12.0, additive: copied from the blueprint. `contextual` must be met in the body copy. */
    placement?: LinkPlacement;
  }>;
  forbidden_claims: string[];
  acceptance_tests: string[];
}

export interface PageContentContractSection {
  section_id: string;
  component_class: string;
  objective: string;
  slots: ContentSlot[];
  content_requirements: {
    requirement_ids: string[];
    topics: string[];
    entities: string[];
    questions: string[];
  };
  allowed_fact_ids: string[];
  proof_requirements: string[];
  conversion_action?: string;
  acceptance_tests: string[];
}

/* ------------------------------------------------------------------ */
/* StructuredContentPackage                                           */
/* ------------------------------------------------------------------ */
export type ContentBlock =
  | {
      kind: "paragraph";
      text: string;
    }
  | {
      kind: "bullets";
      items: string[];
    }
  | {
      kind: "steps";
      items: string[];
    }
  | {
      kind: "quote";
      text: string;
      attribution?: string;
    };

/**
 * Per-route runtime evidence for one structured-content route. Counted during
 * production (never inferred from the sealed validation block): at most one
 * repair per route, at most two generation calls, and zero schema errors for a
 * sealed package (golden oracle: structured_content.*).
 */
export interface StructuredContentRouteEvidence {
  route_id: string;
  repair_attempts: number;
  generation_calls: number;
  validation_calls: number;
  schema_errors: number;
}

export interface StructuredContentPackageV1 {
  schema: typeof WEBSITE_INTELLIGENCE_SCHEMAS.structuredContentPackage;
  page_content_contract_ref: ArtifactRef;
  routes: StructuredContentRoute[];
  validation: {
    seo_blueprint_passed: boolean;
    contract_passed: boolean;
    unsupported_claims: string[];
    failed_requirements: string[];
  };
  /**
   * Measured per-route runtime evidence, in contract route order. Present so
   * the consumer can prove the one-bounded-repair budget without trusting the
   * clean validation block.
   */
  route_evidence: StructuredContentRouteEvidence[];
}

export interface StructuredContentRoute {
  route_id: string;
  path: string;
  metadata: {
    title: string;
    description: string;
  };
  sections: Array<{
    section_id: string;
    eyebrow?: string;
    heading?: string;
    subheading?: string;
    blocks: ContentBlock[];
    cta?: {
      label: string;
      action: string;
    };
  }>;
  faqs: Array<{
    question: string;
    answer: string;
  }>;
  internal_links: Array<{
    target_route_id: string;
    anchor_text: string;
  }>;
  /**
   * 1.12.0, additive: links inside the body copy. Each names the block that says
   * its anchor. The block text stays verbatim; Website-Bot links the words.
   */
  contextual_links?: ContextualLink[];
  /**
   * Website-Bot serializes the final JSON-LD deterministically.
   * SEO-Bot provides content requirements/inputs, not markup ownership.
   */
  schema_content_inputs: {
    faq?: boolean;
    service?: boolean;
    local_business?: boolean;
  };
}

/* ------------------------------------------------------------------ */
/* Artifact aliases                                                   */
/* ------------------------------------------------------------------ */
export type CompetitiveLandscapeArtifact = IntelligenceArtifact<
  "competitive_landscape",
  CompetitiveLandscapeV1
>;
export type WebsiteBuildBlueprintArtifact = IntelligenceArtifact<
  "website_build_blueprint",
  WebsiteBuildBlueprintV2
>;
export type SEOContentBlueprintArtifact = IntelligenceArtifact<
  "seo_content_blueprint",
  SEOContentBlueprintV1
>;
export type PageContentContractArtifact = IntelligenceArtifact<
  "page_content_contract",
  PageContentContractV1
>;
export type StructuredContentPackageArtifact = IntelligenceArtifact<
  "structured_content_package",
  StructuredContentPackageV1
>;

export type WebsiteIntelligenceArtifact =
  | CompetitiveLandscapeArtifact
  | WebsiteBuildBlueprintArtifact
  | SEOContentBlueprintArtifact
  | PageContentContractArtifact
  | StructuredContentPackageArtifact;

/* ------------------------------------------------------------------ */
/* Integrity                                                          */
/* ------------------------------------------------------------------ */
function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeRefs(refs: ArtifactRef[]): ArtifactRef[] {
  return [...refs].sort((a, b) => {
    const ak = `${a.artifact_type}:${a.artifact_id}:${a.payload_digest}`;
    const bk = `${b.artifact_type}:${b.artifact_id}:${b.payload_digest}`;
    return ak.localeCompare(bk);
  });
}

function semanticBody<TType extends IntelligenceArtifactType, TPayload>(input: {
  artifact_type: TType;
  client_id: string;
  input_refs: ArtifactRef[];
  payload: TPayload;
}): unknown {
  return {
    protocol: WEBSITE_INTELLIGENCE_PROTOCOL,
    protocol_version: WEBSITE_INTELLIGENCE_PROTOCOL_VERSION,
    artifact_type: input.artifact_type,
    client_id: input.client_id,
    input_refs: normalizeRefs(input.input_refs),
    payload: input.payload,
  };
}

export function digestIntelligencePayload<TType extends IntelligenceArtifactType, TPayload>(input: {
  artifact_type: TType;
  client_id: string;
  input_refs: ArtifactRef[];
  payload: TPayload;
}): string {
  return sha256(canonicalJson(semanticBody(input)));
}

export function sealIntelligenceArtifact<TType extends IntelligenceArtifactType, TPayload>(input: {
  artifact_type: TType;
  client_id: string;
  build_id: string;
  producer: {
    repo: IntelligenceProducer;
    version: string;
  };
  produced_at?: string;
  input_refs?: ArtifactRef[];
  payload: TPayload;
}): IntelligenceArtifact<TType, TPayload> {
  const inputRefs = normalizeRefs(input.input_refs ?? []);
  const payloadDigest = digestIntelligencePayload({
    artifact_type: input.artifact_type,
    client_id: input.client_id,
    input_refs: inputRefs,
    payload: input.payload,
  });
  return {
    protocol: WEBSITE_INTELLIGENCE_PROTOCOL,
    protocol_version: WEBSITE_INTELLIGENCE_PROTOCOL_VERSION,
    artifact_type: input.artifact_type,
    artifact_id: `${input.artifact_type}:${payloadDigest}`,
    client_id: input.client_id,
    build_id: input.build_id,
    producer: input.producer,
    produced_at: input.produced_at ?? new Date().toISOString(),
    input_refs: inputRefs,
    payload: input.payload,
    integrity: {
      algorithm: "sha256",
      payload_digest: payloadDigest,
    },
  };
}

export function refForArtifact(artifact: WebsiteIntelligenceArtifact): ArtifactRef {
  return {
    artifact_type: artifact.artifact_type,
    artifact_id: artifact.artifact_id,
    payload_digest: artifact.integrity.payload_digest,
  };
}

export function sameArtifactRef(a: ArtifactRef, b: ArtifactRef): boolean {
  return (
    a.artifact_type === b.artifact_type &&
    a.artifact_id === b.artifact_id &&
    a.payload_digest === b.payload_digest
  );
}

export function assertIntelligenceArtifactIntegrity(artifact: WebsiteIntelligenceArtifact): void {
  if (artifact.protocol !== WEBSITE_INTELLIGENCE_PROTOCOL) {
    throw new Error(`INTEL_ARTIFACT_SCHEMA_MISMATCH: unexpected protocol ${artifact.protocol}`);
  }
  if (artifact.protocol_version !== WEBSITE_INTELLIGENCE_PROTOCOL_VERSION) {
    throw new Error(
      `INTEL_ARTIFACT_SCHEMA_MISMATCH: unsupported protocol version ${artifact.protocol_version}`,
    );
  }
  if (artifact.integrity.algorithm !== "sha256") {
    throw new Error("INTEL_ARTIFACT_HASH_MISMATCH: unsupported integrity algorithm");
  }
  const expectedDigest = digestIntelligencePayload({
    artifact_type: artifact.artifact_type,
    client_id: artifact.client_id,
    input_refs: artifact.input_refs,
    payload: artifact.payload,
  });
  if (artifact.integrity.payload_digest !== expectedDigest) {
    throw new Error(
      "INTEL_ARTIFACT_HASH_MISMATCH: payload digest does not match canonical artifact content",
    );
  }
  const expectedArtifactId = `${artifact.artifact_type}:${expectedDigest}`;
  if (artifact.artifact_id !== expectedArtifactId) {
    throw new Error("INTEL_ARTIFACT_HASH_MISMATCH: artifact_id does not match payload digest");
  }
}

/* ------------------------------------------------------------------ */
/* Blueprint V2 law (ADR-0018)                                        */
/* ------------------------------------------------------------------ */

/** A concrete, renderable color value — the thing an observation must never become. */
const CONCRETE_COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|color-mix|lab|lch|oklch|oklab)\s*\(/i;
/** Raw expression markers: markup, CSS declarations/blocks, and embedded assets. */
const RAW_MARKUP = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?>/;
/**
 * A `{ ... : ... }` block: a "{", then a ":" before the next "}", then that "}". This is what
 * `/\{[^}:]*:[^}]*\}/` matched, scanned once instead of backtracking from every "{"
 * (SonarCloud S8786).
 */
const RAW_CSS_BLOCK = {
  test(value: string): boolean {
    let opened = false;
    let declared = false;
    for (const char of value) {
      if (char === "{") opened = true;
      else if (char === ":" && opened) declared = true;
      else if (char === "}") {
        if (declared) return true;
        opened = false;
      }
    }
    return false;
  },
};
const RAW_CSS_DECLARATION =
  /\b(?:color|background|background-color|background-image|font-family|font-size|border-radius|box-shadow|letter-spacing|line-height)\s*:/i;
const RAW_ASSET_REF = /\burl\s*\(|\bdata:[a-z]+\//i;

export class BlueprintContractError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "BlueprintContractError";
    this.code = code;
  }
}

function isHexDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/**
 * WBV2-004: design reference intelligence carries abstracted principles, never
 * raw donor/reference expression. Rejects markup, CSS declarations and blocks,
 * concrete color literals, and embedded asset references in any principle
 * string. Abstract characteristics ("dark-dominant", "generous whitespace")
 * pass; `background:#0b0b0b` does not.
 */
export function assertNoRawExpressionTransfer(values: readonly string[], field: string): void {
  for (const value of values) {
    if (typeof value !== "string") {
      throw new BlueprintContractError(
        "DESIGN_REFERENCE_RAW_TRANSFER",
        `${field} entries must be strings`,
      );
    }
    for (const [pattern, kind] of [
      [RAW_MARKUP, "markup"],
      [RAW_CSS_BLOCK, "a CSS block"],
      [RAW_CSS_DECLARATION, "a CSS declaration"],
      [RAW_ASSET_REF, "an embedded asset reference"],
      [CONCRETE_COLOR, "a concrete color value"],
    ] as const) {
      if (pattern.test(value)) {
        throw new BlueprintContractError(
          "DESIGN_REFERENCE_RAW_TRANSFER",
          `${field} may not transfer ${kind}: ${JSON.stringify(value)}`,
        );
      }
    }
  }
}

/**
 * WBV2-007: observed palettes are never authoritative. An authority declaring
 * no source may carry no tokens; a declared source must carry at least one; and
 * an observed characteristic may never be a concrete color value.
 */
export function assertPaletteNonAuthority(authority: PaletteAuthority): void {
  const tokenCount = Object.keys(authority.tokens).length;
  if (authority.source === "none" && tokenCount > 0) {
    throw new BlueprintContractError(
      "PALETTE_AUTHORITY_LEAK",
      "palette_authority.source is 'none' but authoritative tokens are present; " +
        "observed source/donor/reference colors may not become redesign theme tokens",
    );
  }
  if (authority.source !== "none" && tokenCount === 0) {
    throw new BlueprintContractError(
      "PALETTE_AUTHORITY_EMPTY",
      `palette_authority.source is '${authority.source}' but no tokens were supplied`,
    );
  }
  for (const characteristic of authority.observed_characteristics) {
    if (CONCRETE_COLOR.test(characteristic)) {
      throw new BlueprintContractError(
        "PALETTE_AUTHORITY_LEAK",
        `observed_characteristics must be abstract, not concrete colors: ${JSON.stringify(characteristic)}`,
      );
    }
  }
}

export type MarketAuthoritySource = {
  competitive_landscape_ref?: ArtifactRef;
  first_party_authority?: FirstPartyAuthorityRecord;
};

export type MarketAuthority =
  | { kind: "competitive_landscape"; ref: ArtifactRef }
  | { kind: "first_party"; record: FirstPartyAuthorityRecord };

/**
 * A first-party record is complete only when it says research was not
 * requested, names zero donors, and carries a real spec digest.
 */
export function assertFirstPartyAuthorityRecord(
  record: FirstPartyAuthorityRecord | undefined,
): asserts record is FirstPartyAuthorityRecord {
  if (
    record?.schema !== FIRST_PARTY_AUTHORITY_SCHEMA ||
    record.market_research !== "not_requested" ||
    record.donor_count !== 0 ||
    !isHexDigest(record.domain_spec_digest)
  ) {
    throw new BlueprintContractError(
      "BLUEPRINT_PROVENANCE_INCOMPLETE",
      "first_party_authority must be market_research=not_requested, donor_count=0, and a sha256 domain_spec_digest",
    );
  }
}

function assertLandscapeRef(ref: ArtifactRef | undefined): asserts ref is ArtifactRef {
  if (
    ref?.artifact_type !== "competitive_landscape" ||
    !ref.artifact_id ||
    !isHexDigest(ref.payload_digest)
  ) {
    throw new BlueprintContractError(
      "BLUEPRINT_PROVENANCE_INCOMPLETE",
      "competitive_landscape_ref must be a complete competitive_landscape ArtifactRef",
    );
  }
}

/**
 * Exactly one market authority is present. Neither and both are incomplete.
 * A first-party record is not a substitute landscape.
 */
export function readMarketAuthority(source: MarketAuthoritySource): MarketAuthority {
  const hasLandscape = source.competitive_landscape_ref !== undefined;
  const hasFirstParty = source.first_party_authority !== undefined;
  if (hasLandscape === hasFirstParty) {
    throw new BlueprintContractError(
      "BLUEPRINT_PROVENANCE_INCOMPLETE",
      "market authority must cite exactly one of competitive_landscape_ref or first_party_authority",
    );
  }
  if (hasLandscape) {
    assertLandscapeRef(source.competitive_landscape_ref);
    return { kind: "competitive_landscape", ref: source.competitive_landscape_ref };
  }
  assertFirstPartyAuthorityRecord(source.first_party_authority);
  return { kind: "first_party", record: source.first_party_authority };
}

/** True when both sides cite the same exclusive market authority. */
export function sameMarketAuthority(
  left: MarketAuthoritySource,
  right: MarketAuthoritySource,
): boolean {
  const a = readMarketAuthority(left);
  const b = readMarketAuthority(right);
  if (a.kind !== b.kind) return false;
  if (a.kind === "competitive_landscape" && b.kind === "competitive_landscape") {
    return sameArtifactRef(a.ref, b.ref);
  }
  if (a.kind === "first_party" && b.kind === "first_party") {
    return (
      a.record.schema === b.record.schema &&
      a.record.market_research === b.record.market_research &&
      a.record.donor_count === b.record.donor_count &&
      a.record.domain_spec_digest === b.record.domain_spec_digest
    );
  }
  return false;
}

/**
 * WBV2-009: every sealed blueprint carries provenance for each authoritative
 * semantic input. Structural completeness only — the compiler additionally
 * proves each digest equals the digest of the input it claims to describe.
 */
export function assertProvenanceCompleteness(provenance: BlueprintProvenance): void {
  readMarketAuthority(provenance);
  for (const field of [
    "baseline_digest",
    "client_vision_digest",
    "design_reference_intelligence_digest",
    "pattern_portfolio_digest",
  ] as const) {
    if (!isHexDigest(provenance[field])) {
      throw new BlueprintContractError(
        "BLUEPRINT_PROVENANCE_INCOMPLETE",
        `provenance.${field} must be a sha256 hex digest`,
      );
    }
  }
}

/** WBV2-002: only Website-Bot may produce a website build blueprint. */
export function assertWebsiteBuildBlueprintProducer(artifact: WebsiteBuildBlueprintArtifact): void {
  if (artifact.producer.repo !== "Website-Bot") {
    throw new BlueprintContractError(
      "BLUEPRINT_PRODUCER_FORBIDDEN",
      `WebsiteBuildBlueprint may only be produced by Website-Bot, not ${artifact.producer.repo}`,
    );
  }
}

/**
 * WBV2-001 / WBV2-015: the sealed blueprint is V2 and only V2. A payload
 * carrying the retired V1 schema URI — or any other URI — is rejected outright.
 * There is no downgrade path and no fallback parser.
 */
export function assertWebsiteBuildBlueprintV2(artifact: WebsiteBuildBlueprintArtifact): void {
  assertIntelligenceArtifactIntegrity(artifact);
  assertWebsiteBuildBlueprintProducer(artifact);
  const payload = artifact.payload as Partial<WebsiteBuildBlueprintV2>;
  if (payload.schema !== WEBSITE_INTELLIGENCE_SCHEMAS.websiteBuildBlueprint) {
    throw new BlueprintContractError(
      "BLUEPRINT_SCHEMA_REJECTED",
      `unsupported website-build-blueprint schema ${JSON.stringify(payload.schema)}; ` +
        `the only active contract is ${WEBSITE_INTELLIGENCE_SCHEMAS.websiteBuildBlueprint}`,
    );
  }
  if (payload.build_intent !== "REDESIGN_IMPROVE") {
    throw new BlueprintContractError(
      "BLUEPRINT_SCHEMA_REJECTED",
      "blueprint build_intent must be REDESIGN_IMPROVE",
    );
  }
  if (!payload.provenance) {
    throw new BlueprintContractError(
      "BLUEPRINT_PROVENANCE_INCOMPLETE",
      "blueprint carries no provenance block",
    );
  }
  assertProvenanceCompleteness(payload.provenance);
  if (!payload.design_direction) {
    throw new BlueprintContractError(
      "BLUEPRINT_SCHEMA_REJECTED",
      "blueprint carries no design_direction block",
    );
  }
  assertPaletteNonAuthority(payload.design_direction.palette_authority);
  assertNoRawExpressionTransfer(payload.design_direction.principles, "design_direction.principles");
  assertNoRawExpressionTransfer(
    payload.design_direction.desired_attributes,
    "design_direction.desired_attributes",
  );
  assertNoRawExpressionTransfer(
    payload.design_direction.rejected_attributes,
    "design_direction.rejected_attributes",
  );
}
