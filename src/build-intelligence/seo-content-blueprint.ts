/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Phase 3 — SEOContentBlueprint (strategic reasoning, NO search routing)
 *
 * Consumes CompetitiveLandscape + route identities/purposes + VerifiedBusiness
 * Facts + SEO config. It deliberately does NOT consume WebsiteBuildBlueprintV2
 * — that preserves SEO-Bot's independent authority over the content strategy
 * (WBV2-011), and keeps SEO-Bot downstream of blueprint route identity rather
 * than an input to it (WBV2-006: no cycle). SEO-Bot is design-blind by
 * construction: ClientVision, DesignReferenceSet and DesignReferenceIntelligence
 * are Website-Bot-local types and are not exported by @quantum-l9/bot-interop,
 * so this repo cannot import them even by accident (WBV2-002).
 *
 * Evidence is normalized BEFORE the model: bounded, deterministic page-content
 * metrics for relevant donor ranking URLs only — never raw HTML, never a
 * full-site crawl. The model performs strategic reasoning (requiresSearch=false)
 * and decides search intent, topics, entities, questions, gaps, requirements,
 * internal-link/AEO/metadata requirements, forbidden claims, acceptance tests.
 * It does NOT decide layout, section order, component classes, or final prose —
 * the shared SEOContentBlueprintV1 contract has no such fields.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  assertFirstPartyAuthorityRecord,
  assertIntelligenceArtifactIntegrity,
  type CompetitiveLandscapeArtifact,
  type ContentSlot,
  type FirstPartyAuthorityRecord,
  type ObservedQuestion,
  readMarketAuthority,
  refForArtifact,
  type SEOContentBlueprintArtifact,
  type SEOContentBlueprintRequestRoute,
  type SEOContentBlueprintRoute,
  type SEOContentBlueprintV1,
  sameArtifactRef,
  sameMarketAuthority,
  sealIntelligenceArtifact,
  unavailableTargetSlots,
  type VerifiedBusinessFact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { createModuleLogger } from "../core/logger.js";
import { DataForSeoClient } from "../services/dataforseo.js";
import type { LlmRunRecorder } from "../services/llm-run-recorder.js";
import {
  seoBlueprintBatchOutputTokens,
  seoBlueprintGlobalIntentOutputTokens,
} from "../services/seo-blueprint-output-budget.js";
import { queryTerms } from "./content-duplication.js";
import {
  BudgetExhaustedError,
  type BuildIntelligenceLlm,
  getDeepSeekBuildIntelligenceLlm,
  SpendLedgerIoError,
} from "./deepseek-llm.js";
import { type InternalLinkPlanEvidence, planInternalLinks } from "./internal-link-plan.js";
import { PRODUCER } from "./producer.js";
import { isTerminalLlmFailure } from "./provider-failures.js";
import {
  describeForbiddenClaimInFact,
  describeReclassifiedEntity,
  describeRequirementConflict,
  forbiddenClaimsInFacts,
  type ReclassifiedEntity,
  type RequirementConflict,
  reclassifyComposedEntities,
  resolveBlueprintRoute,
} from "./requirement-satisfiability.js";
import { type GlobalRouteIntentRoute, seoContentBlueprintRoutesSchema } from "./schema-guards.js";
import {
  batchOutputContract,
  globalIntentOutputContract,
  globalRouteIntentPlanSchema,
} from "./seo-blueprint-output-contract.js";

const logger = createModuleLogger("build-intelligence:seo-content-blueprint");

/**
 * Deterministic batch size for full-site blueprint production. The LLM never
 * chooses batching — the producer splits the requested route set into batches
 * of exactly this size (the final batch may be smaller).
 */
export const SEO_BLUEPRINT_BATCH_SIZE = 4;

// The compact per-route strategy summary produced in phase A for ALL routes is
// `GlobalRouteIntentRoute`; its zod authority lives in `schema-guards.js` with
// every other runtime guard for model output.

/**
 * Stable machine code of `SeoContentBlueprintBatchInvalidError`, exported so
 * the API layer can map it without matching on a string literal.
 */
export const SEO_CONTENT_BLUEPRINT_BATCH_INVALID_CODE =
  "SEO_CONTENT_BLUEPRINT_BATCH_INVALID" as const;

/**
 * A batch failed its single bounded repair. The whole artifact fails — a
 * partial route set (24/29) is never sealed as success.
 */
export class SeoContentBlueprintBatchInvalidError extends Error {
  readonly code = SEO_CONTENT_BLUEPRINT_BATCH_INVALID_CODE;
  constructor(message: string) {
    super(message);
    this.name = "SeoContentBlueprintBatchInvalidError";
  }
}

/**
 * The prefix `parseJsonFromLlm` gives a reply that is not JSON at all. Such a
 * reply was received and rejected before the validator ran, so it is a
 * validation failure, not a transport one.
 */
const NON_JSON_REPLY_PREFIX = "LLM did not return valid JSON";

/**
 * Message for a batch that failed. Three cases, told apart by evidence rather
 * than guessed from wording:
 *
 * - the final error IS the validator's rejection (or a non-JSON reply): a reply
 *   arrived and failed validation after the bounded repair — the historical
 *   text, kept verbatim so anything that matches it still does;
 * - the validator rejected an earlier reply but the final error is something
 *   else: the bounded repair CALL failed (timeout, provider fallbacks);
 * - the validator never ran and the reply was not non-JSON: the call itself
 *   failed before any reply could be validated.
 *
 * Only the thrown error's own message is echoed, as before — no model output
 * is added here.
 */
export function describeBatchFailure(
  batchNumber: number,
  error: unknown,
  lastValidationError: unknown,
): string {
  const message = error instanceof Error ? error.message : String(error);
  const validationFailure =
    (lastValidationError !== undefined && error === lastValidationError) ||
    message.startsWith(NON_JSON_REPLY_PREFIX);
  if (validationFailure) {
    return `Batch ${batchNumber} failed validation after its bounded repair: ${message}`;
  }
  if (lastValidationError !== undefined) {
    return (
      `Batch ${batchNumber} LLM call failed during its bounded repair ` +
      `(transport failure, not a validation failure): ${message}`
    );
  }
  return (
    `Batch ${batchNumber} LLM call failed before any reply was validated ` +
    `(transport failure, not a validation failure): ${message}`
  );
}

function normalizeQuery(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * A route's primary information need, as a comparable key: the stemmed subject
 * terms of its primary query, ordered (content-duplication queryTerms).
 * "crm consulting" and "consulting for CRMs" are one need, so two routes cannot
 * own it (campaign 10: one primary information need per route). A query with
 * no subject term keys on its normalized text.
 */
export function informationNeedKey(primaryQuery: string): string {
  const terms = [...queryTerms(primaryQuery)].sort((a, b) => a.localeCompare(b));
  return terms.length > 0 ? terms.join(" ") : normalizeQuery(primaryQuery);
}

export function chunkRoutes<T>(routes: T[], size: number = SEO_BLUEPRINT_BATCH_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < routes.length; index += size) {
    chunks.push(routes.slice(index, index + size));
  }
  return chunks;
}

/**
 * Phase A validation: the `{ "routes": [...] }` envelope the prompt renders
 * from the same schema, then exact route count, exact IDs, no duplicate
 * normalized queries.
 */
function parseGlobalRouteIntentPlan(
  value: unknown,
  requested: Array<{ route_id: string; path: string; purpose: string }>,
): GlobalRouteIntentRoute[] {
  const parsed = globalRouteIntentPlanSchema.parse(value).routes;
  const requestedIds = new Set(requested.map((route) => route.route_id));
  if (parsed.length !== requested.length) {
    throw new Error(
      `Global intent plan produced ${parsed.length} entries for ${requested.length} routes`,
    );
  }
  const seenIds = new Set<string>();
  const seenQueries = new Set<string>();
  const seenNeeds = new Map<string, string>();
  for (const intent of parsed) {
    if (!requestedIds.has(intent.route_id)) {
      throw new Error(`Global intent plan has unexpected route_id: ${intent.route_id}`);
    }
    if (seenIds.has(intent.route_id)) {
      throw new Error(`Global intent plan has duplicate route_id: ${intent.route_id}`);
    }
    seenIds.add(intent.route_id);
    const normalized = normalizeQuery(intent.primary_query);
    if (seenQueries.has(normalized)) {
      throw new Error(`Global intent plan has duplicate primary_query: "${intent.primary_query}"`);
    }
    seenQueries.add(normalized);
    // One primary information need per route: a reworded query is the same need.
    const need = informationNeedKey(intent.primary_query);
    const owner = seenNeeds.get(need);
    if (owner !== undefined) {
      throw new Error(
        `Global intent plan gives routes "${owner}" and "${intent.route_id}" the same primary information need ` +
          `("${intent.primary_query}"); give each route its own primary_query and let the other summarize and link to it`,
      );
    }
    seenNeeds.set(need, intent.route_id);
  }
  return parsed;
}

/** Bounded, deterministic page-content metrics surface (injectable for tests). */
export interface PageContentPort {
  getPageContent(url: string): Promise<{
    wordCount: number;
    headings: number;
    images: number;
    internalLinks: number;
    externalLinks: number;
  }>;
}

export interface SEOContentBlueprintRequest {
  client_id: string;
  build_id: string;
  /** Exclusive with first_party_authority. */
  competitive_landscape?: CompetitiveLandscapeArtifact;
  /** Exclusive with competitive_landscape. Routes and verified facts are sufficient. */
  first_party_authority?: FirstPartyAuthorityRecord;
  /**
   * Route identity. `available_slots`, when present, is the set of content
   * slots the route can present; every requirement must target only those.
   */
  routes: SEOContentBlueprintRequestRoute[];
  business_facts: VerifiedBusinessFact[];
  seo_config?: {
    brand_voice?: string;
    forbidden_claims?: string[];
    aeo_geo_enabled?: boolean;
    notes?: string;
  };
}

/** The supplied CompetitiveLandscape is not usable as blueprint input. */
export class CompetitiveLandscapeInputInvalidError extends Error {
  readonly code = "COMPETITIVE_LANDSCAPE_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "CompetitiveLandscapeInputInvalidError";
  }
}

/** The requested route set is itself malformed (empty, duplicated, unusable). */
export class RouteSetMismatchError extends Error {
  readonly code = "ROUTE_SET_MISMATCH";
  constructor(message: string) {
    super(message);
    this.name = "RouteSetMismatchError";
  }
}

/** Model output does not satisfy the deterministic blueprint contract. */
export class SeoContentBlueprintInvalidError extends Error {
  readonly code = "SEO_CONTENT_BLUEPRINT_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "SeoContentBlueprintInvalidError";
  }
}

/** The sealed blueprint does not reference the exact landscape it consumed. */
export class CompetitiveLandscapeRefMismatchError extends Error {
  readonly code = "COMPETITIVE_LANDSCAPE_REF_MISMATCH";
  constructor(message: string) {
    super(message);
    this.name = "CompetitiveLandscapeRefMismatchError";
  }
}

// Evidence bounds — capped so the model never receives an unbounded payload and
// no full-site crawl is ever performed.
const MAX_DONORS_FOR_EVIDENCE = 6;
const MAX_URLS_PER_DONOR = 1;
const MAX_TOTAL_URLS = 8;

interface NormalizedDonorEvidence {
  domain: string;
  aggregate_visibility: number;
  ranking_url: string;
  organic_rank: number;
  word_count: number;
  headings: number;
  images: number;
  internal_links: number;
  external_links: number;
}

/**
 * Measured evidence about a batched blueprint run, for the integrity receipt.
 * A sealed artifact always carries a clean validation block, so the block
 * itself cannot tell you how the route set was split — this can.
 *
 * `batch_count` is the split the producer actually performed;
 * `completed_batches` is COUNTED as batches finish. They are equal on every
 * sealed artifact (a batch that fails its bounded repair fails the whole
 * artifact, so a partial run never seals) — the counter exists so that
 * invariant is observable rather than assumed.
 *
 * Deliberately NOT recorded here: LLM call counts. `strategizeJson` owns its
 * own bounded repair, so the producer cannot see how many calls a batch really
 * cost, and a counter incremented per batch here would silently understate it.
 * The run recorder (`deps.recorder`) captures them instead, at the LLM boundary
 * where each actual router call is visible — including a bounded repair.
 */
export interface SEOContentBlueprintEvidence {
  route_count: number;
  batch_size: number;
  batch_count: number;
  completed_batches: number;
  /**
   * One line per requirement phrase dropped at acceptance because no copy
   * could carry it (requirement-satisfiability.ts): it names the route, the
   * requirement and the copy rule it contradicted. Absent when none was.
   */
  requirement_warnings?: string[];
  /** The site's link graph as the model proposed it and as planned, and every change between. */
  internal_link_plan?: InternalLinkPlanEvidence;
}

export interface SEOContentBlueprintResult {
  artifact: SEOContentBlueprintArtifact;
  evidence: SEOContentBlueprintEvidence;
}

/**
 * Produce the sealed blueprint. Use `createSEOContentBlueprintWithEvidence`
 * when the caller also needs measured run evidence (the seam proof does).
 */
export async function createSEOContentBlueprint(
  request: SEOContentBlueprintRequest,
  deps: {
    llm?: BuildIntelligenceLlm;
    dataForSeo?: PageContentPort;
    recorder?: LlmRunRecorder;
  } = {},
): Promise<SEOContentBlueprintArtifact> {
  return (await createSEOContentBlueprintWithEvidence(request, deps)).artifact;
}

export async function createSEOContentBlueprintWithEvidence(
  request: SEOContentBlueprintRequest,
  deps: {
    llm?: BuildIntelligenceLlm;
    dataForSeo?: PageContentPort;
    recorder?: LlmRunRecorder;
  } = {},
): Promise<SEOContentBlueprintResult> {
  assertRouteSet(request.routes);
  const hasLandscape = request.competitive_landscape !== undefined;
  const hasFirstParty = request.first_party_authority !== undefined;
  if (hasLandscape === hasFirstParty) {
    throw new CompetitiveLandscapeInputInvalidError(
      "SEOContentBlueprint requires exactly one market authority: competitive_landscape or first_party_authority",
    );
  }
  if (request.first_party_authority) {
    try {
      assertFirstPartyAuthorityRecord(request.first_party_authority);
    } catch (error) {
      throw new CompetitiveLandscapeInputInvalidError(
        error instanceof Error ? error.message : String(error),
      );
    }
  } else if (request.competitive_landscape) {
    assertLandscapeUsable(request.competitive_landscape);
  }

  const llm = deps.llm ?? getDeepSeekBuildIntelligenceLlm();
  const landscape = request.competitive_landscape?.payload;
  // A first-party request has no donor URLs, so it must not construct a
  // DataForSEO client or fetch page-content metrics.
  const evidence = landscape
    ? await gatherDonorEvidence(landscape, deps.dataForSeo ?? new DataForSeoClient())
    : [];
  const market = landscape?.market ?? { market_research: "not_requested" as const };
  const queryPortfolio = landscape?.query_portfolio ?? [];
  const selectedDonors = landscape?.selected_donors ?? [];

  const systemPrompt =
    "You are a senior SEO content strategist. You produce a STRATEGIC content " +
    "blueprint from normalized competitive evidence and verified business facts. " +
    "You decide search intent, supporting queries, topics, entities, questions, " +
    "competitive content gaps, content requirements, internal-link requirements, " +
    "AEO/GEO requirements, metadata requirements, forbidden claims, and acceptance " +
    "tests. You do NOT decide page layout, section order, component classes, visual " +
    "design, CTA placement, or final prose. Respond with ONLY the requested JSON " +
    "shape — no markdown fences, no commentary.";

  const allRouteIds = new Set(request.routes.map((route) => route.route_id));
  const allRouteIndex = request.routes.map((route) => ({
    route_id: route.route_id,
    path: route.path,
    purpose: route.purpose,
    ...(route.keywords && route.keywords.length > 0 ? { keywords: route.keywords } : {}),
  }));

  // ── PHASE A — global route intent plan (one compact call for ALL routes) ────
  const globalIntentPlan = await llm.strategizeJson<GlobalRouteIntentRoute[]>({
    clientId: request.client_id,
    buildId: request.build_id,
    expectedOutputTokens: seoBlueprintGlobalIntentOutputTokens(request.routes.length),
    module: "build-intelligence",
    purpose: `seo-content-blueprint:global-intent:${request.build_id}`,
    systemPrompt,
    userPrompt: JSON.stringify(
      {
        task: "global_route_intent_plan",
        market,
        routes: allRouteIndex,
        verified_business_facts: request.business_facts,
        seo_config: request.seo_config ?? {},
        output_contract: globalIntentOutputContract(),
      },
      null,
      2,
    ),
    validate: (value) => parseGlobalRouteIntentPlan(value, request.routes),
    recorder: deps.recorder,
  });
  const intentById = new Map(globalIntentPlan.map((intent) => [intent.route_id, intent]));

  // ── PHASE B — deterministic route batches (the LLM never chooses batching) ──
  const batches = chunkRoutes(request.routes, SEO_BLUEPRINT_BATCH_SIZE);
  const producedById = new Map<string, SEOContentBlueprintRoute>();
  const requirementWarnings: string[] = [];
  let completedBatches = 0;
  for (const [batchIndex, batch] of batches.entries()) {
    let batchRoutes: SEOContentBlueprintRoute[];
    // Sized from THIS batch's route count, before any call: the output cap is
    // per-route budget × routes, never a flat number a full batch outgrows.
    const batchOutputTokens = seoBlueprintBatchOutputTokens(batch.length);
    // The validator's own rejections, observed so a failed batch can be told
    // apart from a failed call (see describeBatchFailure).
    const batchValidation: { lastError: unknown } = { lastError: undefined };
    const availableSlotsByRoute = availableSlotsForBatch(batch);
    // Requirements dropped by the attempt that was accepted: a rejected first
    // reply's drops are never recorded (each attempt overwrites this).
    let acceptedDrops: RequirementConflict[] = [];
    let acceptedReclassified: ReclassifiedEntity[] = [];
    try {
      batchRoutes = await llm.strategizeJson<SEOContentBlueprintRoute[]>({
        clientId: request.client_id,
        buildId: request.build_id,
        expectedOutputTokens: batchOutputTokens,
        module: "build-intelligence",
        purpose: `seo-content-blueprint:batch-${batchIndex + 1}:${request.build_id}`,
        systemPrompt,
        userPrompt: JSON.stringify(
          {
            task: "seo_content_blueprint_batch",
            market,
            query_portfolio: queryPortfolio,
            selected_donors: selectedDonors,
            normalized_donor_evidence: evidence,
            all_route_index: allRouteIndex,
            global_route_intent_plan: globalIntentPlan,
            current_batch: batch,
            verified_business_facts: request.business_facts,
            seo_config: request.seo_config ?? {},
            output_contract: {
              ...batchOutputContract({ firstParty: !landscape, availableSlotsByRoute }),
              one_entry_per_route_id: batch.map((route) => route.route_id),
              note: `Return a single JSON object whose only top-level key is "routes": an array of exactly one route object per route_id in the current_batch, in the same order, matching route_shape exactly. The global strategy is already decided — do not silently change it in this batch. The verified business facts are COMPLETE: never demand case studies, substantiated innovations, client examples, metrics, credentials, or industry-specific proof the facts cannot support — such requirements make the contract unsatisfiable and the build fails closed.${
                landscape
                  ? ""
                  : " Market research was not requested: competitive_gaps must be an empty array and donor_domains must stay empty. Do not invent competitor domains."
              }`,
            },
          },
          null,
          2,
        ),
        validate: (value) => {
          try {
            const reconciled = reconcileBatch(value, batch, allRouteIds, intentById, {
              firstParty: !landscape,
              availableSlotsByRoute,
              businessFacts: request.business_facts,
              requestForbiddenClaims: request.seo_config?.forbidden_claims ?? [],
            });
            acceptedDrops = reconciled.dropped;
            acceptedReclassified = reconciled.reclassified;
            return reconciled.routes;
          } catch (validationError) {
            batchValidation.lastError = validationError;
            throw validationError;
          }
        },
        recorder: deps.recorder,
      });
    } catch (error) {
      // A truncated reply, a provider or credential failure, a spend refusal
      // and a spend-ledger failure are their own typed failures (they name the
      // operation and this batch): never relabelled as invalid content, and
      // none of them spent a repair.
      if (isTerminalLlmFailure(error)) throw error;
      // A batch that fails its one bounded repair fails the whole artifact —
      // but the message says WHY: a reply that failed validation is not the
      // same failure as a call that never produced a reply (timeout, every
      // provider fallback failed).
      throw new SeoContentBlueprintBatchInvalidError(
        describeBatchFailure(batchIndex + 1, error, batchValidation.lastError),
      );
    }
    for (const route of batchRoutes) {
      producedById.set(route.route_id, route);
    }
    for (const route of batchRoutes) {
      const inFacts = forbiddenClaimsInFacts(
        route,
        request.business_facts,
        request.seo_config?.forbidden_claims ?? [],
      );
      for (const entry of inFacts) {
        const warning = `FORBIDDEN_CLAIM_IN_FACT: ${describeForbiddenClaimInFact(entry)}`;
        requirementWarnings.push(warning);
        // The claim and fact id come from the request body, so they stay out of
        // the log message (CodeQL js/log-injection); the full warning is in the
        // evidence's requirement_warnings.
        logger.warn(
          { clientId: request.client_id, buildId: request.build_id, routeId: entry.route_id },
          "FORBIDDEN_CLAIM_IN_FACT: a verified fact states one of this route's forbidden claims whole; see requirement_warnings",
        );
      }
    }
    for (const entry of acceptedReclassified) {
      const code =
        entry.moved_to === null ? "REQUIREMENT_KEPT_LITERAL" : "REQUIREMENT_RECLASSIFIED";
      requirementWarnings.push(`${code}: ${describeReclassifiedEntity(entry)}`);
      logger.warn(
        { clientId: request.client_id, buildId: request.build_id, routeId: entry.route_id },
        `${code}: a composed entity was reclassified or kept literal; see requirement_warnings`,
      );
    }
    for (const conflict of acceptedDrops) {
      const warning = `REQUIREMENT_DROPPED: ${describeRequirementConflict(conflict)}; a requirement no copy can satisfy is not a requirement`;
      requirementWarnings.push(warning);
      logger.warn(
        { clientId: request.client_id, buildId: request.build_id, routeId: conflict.route_id },
        warning,
      );
    }
    completedBatches += 1;
  }

  // ── Deterministic merge in requested order, then whole-site validation ──────
  const merged = request.routes.map((route) => {
    const produced = producedById.get(route.route_id);
    if (!produced) {
      throw new SeoContentBlueprintBatchInvalidError(
        `No produced route for requested route_id: ${route.route_id}`,
      );
    }
    return produced;
  });
  // No batch sees the whole site, so the link graph is decided here, once.
  const { routes, evidence: linkPlan } = planInternalLinks(merged, request.routes);
  if (linkPlan.gaps.length > 0) {
    logger.warn(
      { clientId: request.client_id, buildId: request.build_id, gaps: linkPlan.gaps },
      "INTERNAL_LINK_PLAN_GAP: some pages could not be given the links they need",
    );
  }
  // The first-party `competitive_gaps must be []` rule is enforced per batch in
  // reconcileBatch, inside the batch's one bounded repair; a merged route can
  // only come from a batch that passed it.
  assertWholeSiteBlueprint(routes, request.routes, allRouteIds);
  const questionEvidence = landscape?.question_evidence;
  const routesWithEvidence = questionEvidence
    ? routes.map((route) => withObservedQuestions(route, questionEvidence.items))
    : routes;

  const landscapeRef = request.competitive_landscape
    ? refForArtifact(request.competitive_landscape)
    : undefined;
  const payload: SEOContentBlueprintV1 = {
    schema: WEBSITE_INTELLIGENCE_SCHEMAS.seoContentBlueprint,
    ...(landscapeRef ? { competitive_landscape_ref: landscapeRef } : {}),
    ...(request.first_party_authority
      ? { first_party_authority: request.first_party_authority }
      : {}),
    batch_size: SEO_BLUEPRINT_BATCH_SIZE,
    batch_count: chunkRoutes(request.routes, SEO_BLUEPRINT_BATCH_SIZE).length,
    routes: routesWithEvidence,
    ...(questionEvidence ? { question_evidence_status: questionEvidence.status } : {}),
  };

  // Exact lineage, proven rather than assumed.
  readMarketAuthority(payload);
  if (
    landscapeRef &&
    (!payload.competitive_landscape_ref ||
      !sameArtifactRef(payload.competitive_landscape_ref, landscapeRef))
  ) {
    throw new CompetitiveLandscapeRefMismatchError(
      "Sealed blueprint does not reference the exact CompetitiveLandscape supplied in the request",
    );
  }
  if (
    request.first_party_authority &&
    !sameMarketAuthority(payload, { first_party_authority: request.first_party_authority })
  ) {
    throw new CompetitiveLandscapeRefMismatchError(
      "Sealed blueprint does not cite the first-party authority supplied in the request",
    );
  }

  const artifact = sealIntelligenceArtifact({
    artifact_type: "seo_content_blueprint",
    client_id: request.client_id,
    build_id: request.build_id,
    producer: PRODUCER,
    input_refs: landscapeRef ? [landscapeRef] : [],
    payload,
  });

  logger.info(
    {
      clientId: request.client_id,
      buildId: request.build_id,
      routes: routes.length,
      batches: batches.length,
      competitiveLandscapeRef: payload.competitive_landscape_ref?.artifact_id,
      firstPartyDigest: payload.first_party_authority?.domain_spec_digest,
      artifactId: artifact.artifact_id,
    },
    "SEOContentBlueprint sealed",
  );

  return {
    artifact,
    evidence: {
      route_count: request.routes.length,
      batch_size: SEO_BLUEPRINT_BATCH_SIZE,
      batch_count: batches.length,
      completed_batches: completedBatches,
      ...(requirementWarnings.length > 0 ? { requirement_warnings: requirementWarnings } : {}),
      internal_link_plan: linkPlan,
    },
  };
}

/** The requested route set is the identity authority — it must be well formed. */
function assertRouteSet(routes: SEOContentBlueprintRequest["routes"]): void {
  if (routes.length === 0) {
    throw new RouteSetMismatchError("at least one route identity is required");
  }
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  for (const route of routes) {
    if (seenIds.has(route.route_id)) {
      throw new RouteSetMismatchError(
        `duplicate route_id in requested route set: ${route.route_id}`,
      );
    }
    if (seenPaths.has(route.path)) {
      throw new RouteSetMismatchError(`duplicate path in requested route set: ${route.path}`);
    }
    seenIds.add(route.route_id);
    seenPaths.add(route.path);
  }
}

/**
 * A blueprint may only be built on a landscape that is intact AND complete.
 * Building strategy on an incomplete donor cohort is exactly the failure mode
 * this producer exists to prevent.
 */
function assertLandscapeUsable(landscape: CompetitiveLandscapeArtifact): void {
  assertIntelligenceArtifactIntegrity(landscape);
  if (landscape.artifact_type !== "competitive_landscape") {
    throw new CompetitiveLandscapeInputInvalidError(
      `expected a competitive_landscape artifact, received ${landscape.artifact_type}`,
    );
  }
  if (landscape.payload.schema !== WEBSITE_INTELLIGENCE_SCHEMAS.competitiveLandscape) {
    throw new CompetitiveLandscapeInputInvalidError(
      `unexpected CompetitiveLandscape payload schema: ${landscape.payload.schema}`,
    );
  }
  if (!landscape.payload.evidence_complete) {
    throw new CompetitiveLandscapeInputInvalidError(
      "CompetitiveLandscape is not evidence_complete; refusing to build a blueprint on partial competitive intelligence",
    );
  }
  if (landscape.payload.selected_donors.length === 0) {
    throw new CompetitiveLandscapeInputInvalidError("CompetitiveLandscape has no selected donors");
  }
  if (landscape.payload.observations.length === 0) {
    throw new CompetitiveLandscapeInputInvalidError(
      "CompetitiveLandscape has no SERP observations",
    );
  }
}

/**
 * Deterministic, bounded page-content evidence for the top donors. Pulls only
 * donor ranking URLs (from the landscape observations), dedupes identical URLs,
 * caps per-donor and total, and surfaces numeric metrics only — never raw HTML.
 * Individual fetch failures degrade gracefully (that donor contributes no
 * metrics) so evidence gathering never fails the whole blueprint.
 */
async function gatherDonorEvidence(
  landscape: CompetitiveLandscapeArtifact["payload"],
  dataForSeo: PageContentPort,
): Promise<NormalizedDonorEvidence[]> {
  const observationById = new Map(landscape.observations.map((obs) => [obs.observation_id, obs]));
  const evidence: NormalizedDonorEvidence[] = [];
  const seenUrls = new Set<string>();

  for (const donor of landscape.selected_donors.slice(0, MAX_DONORS_FOR_EVIDENCE)) {
    if (evidence.length >= MAX_TOTAL_URLS) break;
    const donorObservations = donor.observation_ids
      .map((id) => observationById.get(id))
      .filter((obs): obs is NonNullable<typeof obs> => Boolean(obs))
      .sort((a, b) => a.rank - b.rank);
    await collectDonorMetrics(donor, donorObservations, dataForSeo, seenUrls, evidence);
  }
  return evidence;
}

/**
 * Pull page-content metrics for one donor's ranked URLs, honoring the
 * per-donor and total URL caps. Individual fetch failures are skipped with a
 * warning so evidence gathering never fails the whole blueprint.
 */
async function collectDonorMetrics(
  donor: CompetitiveLandscapeArtifact["payload"]["selected_donors"][number],
  donorObservations: Array<{ url: string; rank: number }>,
  dataForSeo: PageContentPort,
  seenUrls: Set<string>,
  evidence: NormalizedDonorEvidence[],
): Promise<void> {
  let perDonor = 0;
  for (const obs of donorObservations) {
    if (perDonor >= MAX_URLS_PER_DONOR || evidence.length >= MAX_TOTAL_URLS) break;
    if (seenUrls.has(obs.url)) continue;
    seenUrls.add(obs.url);
    perDonor += 1;
    try {
      const metrics = await dataForSeo.getPageContent(obs.url);
      evidence.push({
        domain: donor.domain,
        aggregate_visibility: donor.aggregate_visibility,
        ranking_url: obs.url,
        organic_rank: obs.rank,
        word_count: metrics.wordCount,
        headings: metrics.headings,
        images: metrics.images,
        internal_links: metrics.internalLinks,
        external_links: metrics.externalLinks,
      });
    } catch (error) {
      // A spend refusal is a hard stop for the build, not a failed page.
      if (error instanceof BudgetExhaustedError || error instanceof SpendLedgerIoError) throw error;
      logger.warn(
        { url: obs.url, error: error instanceof Error ? error.message : String(error) },
        "Donor page-content pull failed; skipping this URL",
      );
    }
  }
}

/**
 * Validate ONE batch's model output against its own route identities, the
 * all-route ID set (internal-link authority), and the global intent plan
 * (strategy authority). The split authorities mean a batch can link to any
 * route on the site, but can never invent routes, and can never silently
 * change the global strategy.
 */
function reconcileBatch(
  value: unknown,
  batch: Array<{ route_id: string; path: string; purpose: string }>,
  allRouteIds: Set<string>,
  intentById: Map<string, GlobalRouteIntentRoute>,
  options: {
    firstParty: boolean;
    availableSlotsByRoute?: ReadonlyMap<string, readonly ContentSlot[]>;
    /** The request's verified facts: they decide which build-mechanics terms are grounded. */
    businessFacts: VerifiedBusinessFact[];
    /** The request's own forbidden claims (`seo_config.forbidden_claims`), checked with each route's. */
    requestForbiddenClaims?: readonly string[];
  },
): {
  routes: SEOContentBlueprintRoute[];
  dropped: RequirementConflict[];
  reclassified: ReclassifiedEntity[];
} {
  // Slot vocabulary is enforced here: `target_slots` is a zod enum over the
  // shared ContentSlot union, so an invented slot name fails the parse.
  const parsed = seoContentBlueprintRoutesSchema.parse(value);
  const byId = new Map(parsed.routes.map((route) => [route.route_id, route]));

  if (byId.size !== parsed.routes.length) {
    throw new Error("Duplicate route_id in model output");
  }

  const batchIds = new Set(batch.map((route) => route.route_id));
  // Output route IDs must equal batch route IDs EXACTLY — no missing, no extras,
  // and no route belonging to another batch.
  const unexpected = parsed.routes.map((route) => route.route_id).filter((id) => !batchIds.has(id));
  if (unexpected.length > 0) {
    throw new Error(`Batch contains route_id(s) outside this batch: ${unexpected.join(", ")}`);
  }

  const routes = batch.map((route) => {
    const produced = byId.get(route.route_id);
    if (!produced) {
      throw new Error(`Missing blueprint for required route_id: ${route.route_id}`);
    }
    const intent = intentById.get(route.route_id);
    if (!intent) {
      throw new Error(`Missing global intent plan entry for route_id: ${route.route_id}`);
    }
    // Re-assert identity from the request (authority) and strategy from the
    // global intent plan (authority); keep the model's strategic detail fields.
    return {
      ...produced,
      route_id: route.route_id,
      path: route.path,
      search_intent: {
        ...produced.search_intent,
        primary: intent.primary_intent,
        journey_stage: intent.journey_stage,
      },
      targets: { ...produced.targets, primary_query: intent.primary_query },
    };
  });

  assertBatchSemantics(routes, allRouteIds);
  if (options.firstParty) {
    // Rejected, never stripped: a reply that invents competitor gaps on a
    // first-party build is repaired by the model or the batch fails.
    const withGaps = routes
      .filter((route) => route.competitive_gaps.length > 0)
      .map((route) => route.route_id);
    if (withGaps.length > 0) {
      throw new Error(
        `first-party SEOContentBlueprint must not carry competitive gaps: competitive_gaps must be [] on route(s) ${withGaps.join(", ")}`,
      );
    }
  }
  assertTargetSlotsAvailable(routes, options.availableSlotsByRoute ?? new Map());
  return resolveRequirementConflicts(
    routes,
    options.businessFacts,
    options.requestForbiddenClaims ?? [],
  );
}

/**
 * Requirement satisfiability at acceptance (CTO rulings, c8-live-2 and
 * LIVE-F-2): a requirement that names build-mechanics vocabulary, or every
 * word of a forbidden claim, is dropped and recorded; a literal one that
 * demands a claim the same route forbids is thrown, so the model
 * repairs it inside the batch's one bounded repair, and a repair that still
 * contradicts fails the batch typed (SEO_CONTENT_BLUEPRINT_BATCH_INVALID) —
 * before any structured-content call is paid for.
 */
function resolveRequirementConflicts(
  routes: SEOContentBlueprintRoute[],
  facts: VerifiedBusinessFact[],
  requestForbiddenClaims: readonly string[],
): {
  routes: SEOContentBlueprintRoute[];
  dropped: RequirementConflict[];
  reclassified: ReclassifiedEntity[];
} {
  // Composed entities become topics first (LIVE-F-9), so the satisfiability
  // checks judge each requirement in the field that will enforce it.
  const reclassifications = routes.map((route) => reclassifyComposedEntities(route, facts));
  const resolutions = reclassifications.map(({ route }) =>
    resolveBlueprintRoute(route, facts, requestForbiddenClaims),
  );
  const unresolved = resolutions.flatMap((resolution) => resolution.unresolved);
  if (unresolved.length > 0) {
    throw new Error(
      `Requirement contradicts a copy rule on the same route (a requirement must be satisfiable by copy that passes every rule; drop or rewrite it): ${unresolved
        .map(describeRequirementConflict)
        .join("; ")}`,
    );
  }
  return {
    routes: resolutions.map((resolution) => resolution.route),
    dropped: resolutions.flatMap((resolution) => resolution.dropped),
    reclassified: reclassifications.flatMap((entry) => entry.reclassified),
  };
}

/**
 * The requester's `available_slots` for the batch routes that carry it, keyed
 * by route_id. A route without the field (an older requester) is absent from
 * the map and stays unconstrained.
 */
function availableSlotsForBatch(
  batch: SEOContentBlueprintRequestRoute[],
): Map<string, readonly ContentSlot[]> {
  // A Map, not an object: route ids are request data, and an object would
  // route a "__proto__" id through the prototype setter.
  const byRoute = new Map<string, readonly ContentSlot[]>();
  for (const route of batch) {
    if (route.available_slots !== undefined) byRoute.set(route.route_id, route.available_slots);
  }
  return byRoute;
}

/**
 * Every requirement targets only slots its route can present. It runs inside
 * the batch's validator, so a violation is fed back to the model through the
 * batch's one bounded repair; a repair that still violates it fails the batch
 * typed (SEO_CONTENT_BLUEPRINT_BATCH_INVALID). Without it the violation only
 * surfaces in Website-Bot's contract compiler, after the paid call.
 */
function assertTargetSlotsAvailable(
  routes: SEOContentBlueprintRoute[],
  availableSlotsByRoute: ReadonlyMap<string, readonly ContentSlot[]>,
): void {
  const violations: string[] = [];
  for (const route of routes) {
    const available = availableSlotsByRoute.get(route.route_id);
    if (available === undefined) continue;
    for (const requirement of route.requirements) {
      const unavailable = unavailableTargetSlots(requirement.target_slots, available);
      if (unavailable.length === 0) continue;
      violations.push(
        `route "${route.route_id}" requirement "${requirement.requirement_id}" targets ${unavailable.join(", ")}, which the route cannot present (available_slots: ${available.length > 0 ? available.join(", ") : "none"})`,
      );
    }
  }
  if (violations.length > 0) {
    throw new Error(`Requirement target_slots outside available_slots: ${violations.join("; ")}`);
  }
}

/**
 * Deterministic semantic checks the zod shape cannot express, scoped to a
 * batch: internal links may target ANY route on the site (allRouteIds), and
 * requirement ids must be unique per route with valid target slots.
 */
function assertBatchSemantics(routes: SEOContentBlueprintRoute[], allRouteIds: Set<string>): void {
  for (const route of routes) {
    for (const link of route.internal_links) {
      if (!allRouteIds.has(link.target_route_id)) {
        throw new Error(
          `Route "${route.route_id}" links to unknown target_route_id "${link.target_route_id}"`,
        );
      }
      if (link.target_route_id === route.route_id) {
        throw new Error(`Route "${route.route_id}" links to itself`);
      }
    }
    const requirementIds = new Set<string>();
    for (const requirement of route.requirements) {
      if (requirementIds.has(requirement.requirement_id)) {
        throw new Error(
          `Route "${route.route_id}" has duplicate requirement_id "${requirement.requirement_id}"`,
        );
      }
      requirementIds.add(requirement.requirement_id);
      if (requirement.target_slots.length === 0) {
        throw new Error(
          `Route "${route.route_id}" requirement "${requirement.requirement_id}" targets no content slot`,
        );
      }
    }
  }
}

/**
 * Whole-site semantic validator run on the deterministic merge before sealing:
 * same route count, exact requested order and paths, no duplicate route IDs,
 * no unknown internal-link targets, no self-links, no duplicate requirement
 * IDs, all target slots valid, and no unintended duplicate primary queries.
 */
function assertWholeSiteBlueprint(
  routes: SEOContentBlueprintRoute[],
  requested: Array<{ route_id: string; path: string; purpose: string }>,
  allRouteIds: Set<string>,
): void {
  if (routes.length !== requested.length) {
    throw new SeoContentBlueprintBatchInvalidError(
      `Whole-site merge produced ${routes.length} routes for ${requested.length} requested`,
    );
  }
  const seenQueries = new Set<string>();
  for (let index = 0; index < requested.length; index++) {
    const route = routes[index];
    const wanted = requested[index];
    if (route.route_id !== wanted.route_id || route.path !== wanted.path) {
      throw new SeoContentBlueprintBatchInvalidError(
        `Whole-site merge order/path mismatch at index ${index}: expected ${wanted.route_id} (${wanted.path}), got ${route.route_id} (${route.path})`,
      );
    }
    const normalized = normalizeQuery(route.targets.primary_query);
    if (seenQueries.has(normalized)) {
      throw new SeoContentBlueprintBatchInvalidError(
        `Whole-site merge has duplicate primary_query: "${route.targets.primary_query}"`,
      );
    }
    seenQueries.add(normalized);
  }
  assertBatchSemantics(routes, allRouteIds);
}

/**
 * Question-evidence hand-off (F-005, bot-interop 1.8.0). The questions the
 * landscape observed on the SERP of one of this route's target queries are
 * carried, unchanged, on exactly one of its requirements: the first that
 * carries inferred questions, else the first. They are never merged into the
 * model's inferred `questions`. A landscape without question evidence (sealed
 * before 1.8.0) changes nothing, so its blueprint keeps its digest.
 */
function withObservedQuestions(
  route: SEOContentBlueprintRoute,
  items: ReadonlyArray<ObservedQuestion & { query_id: string }>,
): SEOContentBlueprintRoute {
  if (route.requirements.length === 0) return route;
  const targetQueries = new Set(
    [route.targets.primary_query, ...route.targets.supporting_queries].map(normalizeQuery),
  );
  const seen = new Set<string>();
  const observed: ObservedQuestion[] = [];
  for (const item of items) {
    if (!targetQueries.has(normalizeQuery(item.query))) continue;
    const key = normalizeQuery(item.text);
    if (seen.has(key)) continue;
    seen.add(key);
    observed.push({
      question_id: item.question_id,
      text: item.text,
      kind: item.kind,
      query: item.query,
      source: item.source,
      captured_at: item.captured_at,
    });
  }
  if (observed.length === 0) return route;
  const index = Math.max(
    0,
    route.requirements.findIndex((requirement) => requirement.questions.length > 0),
  );
  return {
    ...route,
    requirements: route.requirements.map((requirement, at) =>
      at === index ? { ...requirement, observed_questions: observed } : requirement,
    ),
  };
}
