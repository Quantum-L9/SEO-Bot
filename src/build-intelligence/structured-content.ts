/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Phase 4 — StructuredContentPackage (final prose, SEO-Bot owned)
 *
 * Lineage is checked FIRST (`assertIntelligenceArtifactIntegrity`) so an invalid
 * PageContentContract is rejected BEFORE any LLM spend. Prose is generated PER
 * ROUTE (one owner, not one enormous whole-site prompt): each route call sees
 * only its own contract route + allowed facts — never raw competitor pages or
 * Website-Bot implementation details.
 *
 * Generation → validation (Phase 5) → ONE bounded repair scoped to the failing
 * route(s) + their failed requirements → terminal typed failure. Passing routes
 * are never regenerated. The package seals only when every route passes.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  assertIntelligenceArtifactIntegrity,
  type JudgeReportV1,
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  refForArtifact,
  type SEOContentBlueprintArtifact,
  type SpecFactIndex,
  type StructuredContentPackageArtifact,
  type StructuredContentPackageV1,
  type StructuredContentRoute,
  sameArtifactRef,
  sealIntelligenceArtifact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
  withoutSpecFactSentences,
} from "@quantum-l9/bot-interop";
import { createModuleLogger } from "../core/logger.js";
import type { LlmCallCounter } from "../services/llm.js";
import type { LlmRunRecorder } from "../services/llm-run-recorder.js";
import {
  buildFactCorpus,
  type ClassifiedRequirementFailure,
  CREDENTIAL_CLAIM_TOKENS,
  checkRouteGrounding,
  classifyRequirementFailure,
  collectRouteText,
  isIdentifierLikeFactValue,
  MAGNITUDE_PHRASES,
  mapModelWrittenSentences,
  type RouteRequirementChecklist,
  routeRequirementChecklist,
  SUBSTANCE_MIN_WORDS,
  verifiedFactIndexFor,
} from "./claim-grounding.js";
import {
  type ContentUnit,
  contentUnits,
  contentWords,
  DUPLICATE_MIN_WORDS,
  findContentFindings,
  findContentReport,
  isSpecFactUnit,
  requestSpecFacts,
  stripInternalLabelEyebrows,
  ungroundedMechanicsTerms,
} from "./content-duplication.js";
import {
  type RouteValidation,
  type RouteValidationVerdict,
  validateRouteDeterministic,
  validateRouteWithJudge,
} from "./content-validator.js";
import {
  contextualLinkFindings,
  dropImpossibleLinks,
  knownRoutes,
  unplaceableTargets,
  withContextualLinks,
} from "./contextual-links.js";
import { type BuildIntelligenceLlm, getDeepSeekBuildIntelligenceLlm } from "./deepseek-llm.js";
import { DEFAULT_JUDGE_ENFORCEMENT, type JudgeEnforcement } from "./judge-enforcement.js";
import { byCodeUnit } from "./ordering.js";
import { PRODUCER } from "./producer.js";
import { isTerminalLlmFailure } from "./provider-failures.js";
import {
  type RenderedContentRuleInputs,
  renderedRuleInputsFor,
} from "./rendered-content-findings.js";
import { renderedSiteRulesPrompt } from "./rendered-site-rules-prompt.js";
import {
  contractRequirementConflicts,
  describeRequirementConflict,
} from "./requirement-satisfiability.js";
import {
  resolveSamePageDuplicates,
  samePageDuplicateRepairInstruction,
  verbatimFactPlacement,
} from "./same-page-duplicates.js";
import {
  type SchemaFailure,
  STRUCTURED_CONTENT_OUTPUT_CONTRACT,
  schemaFailureDetails,
  structuredContentRouteSchema,
} from "./schema-guards.js";
import {
  buildSemanticJudgeReport,
  initialDisposition,
  SEMANTIC_JUDGE_RUBRIC_VERSION,
  type SemanticJudgeOutcome,
  type VerifiedJudgeFinding,
} from "./semantic-judge-report.js";
import { type AcceptedMetadata, sharedMetadataWarnings } from "./shared-metadata.js";
import {
  FAQ_ANSWER_MIN_WORDS,
  FAQ_MIN_ITEMS,
  faqProvenance,
  observedQuestionsPromptBlock,
  type QuestionEvidence,
  questionEvidenceFromBlueprint,
  type RouteFaqProvenance,
} from "./structured-content-faq.js";
import {
  type AcceptedRouteRecord,
  fileStructuredContentResumeStore,
  priorDigest,
  requirementsDigest,
  type StructuredContentResumeStore,
} from "./structured-content-resume.js";

const logger = createModuleLogger("build-intelligence:structured-content");

export interface StructuredContentRequest {
  client_id: string;
  build_id: string;
  page_content_contract: PageContentContractArtifact;
  /**
   * Optional blueprint for search-intent cross-checks during validation. It
   * also carries the research lane's question evidence (F-005:
   * `question_evidence_status`, requirement `observed_questions`), which FAQ
   * provenance and the writer's prompt read (structured-content-faq.ts).
   */
  seo_content_blueprint?: SEOContentBlueprintArtifact;
}

/**
 * What the producer learned about a package beyond its sealed payload: the
 * semantic judge's reports and the deterministic warnings (findings that fail
 * nothing). Returned beside the artifact and in the typed error bodies, never
 * inside the sealed payload (ADR-0019).
 */
export const STRUCTURED_CONTENT_REPORT_SCHEMA = "l9.seo-bot-structured-content-report/v1" as const;

export interface StructuredContentWarning {
  route_id: string;
  warning: string;
}

export interface StructuredContentReport {
  schema: typeof STRUCTURED_CONTENT_REPORT_SCHEMA;
  judge_enforcement: JudgeEnforcement;
  judge_reports: JudgeReportV1[];
  content_warnings: StructuredContentWarning[];
}

/** A typed producer failure that carries what was learned before it failed. */
export interface CarriesStructuredContentReport {
  structured_content_report?: StructuredContentReport;
}

/** Thrown when a route still fails its requirements after the one bounded repair. */
export class ContentRequirementUnsatisfiedError
  extends Error
  implements CarriesStructuredContentReport
{
  readonly code = "CONTENT_REQUIREMENT_UNSATISFIED";
  structured_content_report?: StructuredContentReport;
  constructor(
    message: string,
    readonly failedRequirements: string[],
    readonly unsupportedClaims: string[] = [],
  ) {
    super(message);
    this.name = "ContentRequirementUnsatisfiedError";
  }
}

/** The supplied PageContentContract is not a usable generation authority. */
export class PageContentContractInvalidError extends Error {
  readonly code = "PAGE_CONTENT_CONTRACT_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "PageContentContractInvalidError";
  }
}

/** The sealed package's route set does not exactly match the contract's. */
export class StructuredContentRouteMismatchError extends Error {
  readonly code = "STRUCTURED_CONTENT_ROUTE_MISMATCH";
  constructor(message: string) {
    super(message);
    this.name = "StructuredContentRouteMismatchError";
  }
}

/** The sealed package does not reference the exact contract it was built from. */
export class ArtifactLineageMismatchError extends Error {
  readonly code = "ARTIFACT_LINEAGE_MISMATCH";
  constructor(message: string) {
    super(message);
    this.name = "ArtifactLineageMismatchError";
  }
}

/**
 * A route still violates the strict output SHAPE after the one bounded repair
 * (missing `blocks`, alias fields like `content`/`body`/`copy`/`paragraphs`,
 * unknown keys, or any other zod-strict failure). Malformed LLM JSON is a
 * generation failure — bounded and repaired — never a fatal parse error; a
 * second shape failure is terminal with THIS typed error (→ 422).
 */
export class StructuredContentShapeError extends Error implements CarriesStructuredContentReport {
  readonly code = "STRUCTURED_CONTENT_SHAPE_INVALID";
  structured_content_report?: StructuredContentReport;
  constructor(message: string) {
    super(message);
    this.name = "StructuredContentShapeError";
  }
}

/**
 * Measured evidence about the run, for the integrity receipt. Every counter is
 * COUNTED from actual LLM calls, never inferred — a sealed package always has a
 * clean validation block, so the block itself cannot tell you whether a repair
 * happened or how many calls it took. `repair_attempts` is bounded by
 * construction: at most `route_count` and at most one per route.
 */
export interface StructuredContentEvidence {
  route_count: number;
  generation_llm_calls: number;
  semantic_validation_llm_calls: number;
  repair_attempts: number;
  schema_failure_count: number;
  repaired_route_ids: string[];
  /**
   * Routes taken from the resume store: accepted by an earlier request for the
   * same contract, so this run made no provider call for them. The package
   * totals above count only calls made in this run.
   */
  resumed_route_ids?: string[];
  /** Semantic-judge enforcement the run was produced under (ADR-0019). */
  judge_enforcement?: JudgeEnforcement;
  /**
   * One shared `l9.judge-report/v1` report per judged (or deliberately not
   * judged) draft, in production order: a repaired route has one for its first
   * draft and one for its repair. Each report's subject names the route and the
   * digest of the exact text judged.
   */
  judge_reports?: JudgeReportV1[];
  /**
   * Deterministic warnings on the accepted routes: cross-route near-duplicates
   * and exact repeats in functional or FAQ sections (content-duplication.ts).
   * They fail nothing and are reported so the consumer can see them.
   */
  content_warnings?: StructuredContentWarning[];
  /**
   * Provenance of every accepted FAQ item, per route in contract order:
   * `observed` (question id, kind, query, source, capture time) or `inferred`
   * (F-008). Carried beside the sealed package, never inside it.
   */
  faq_provenance?: RouteFaqProvenance[];
  /** The question evidence status the FAQs were written under (F-005). */
  question_evidence_status?: QuestionEvidence["status"];
  /**
   * Per-route ownership of generation spend. Each route carries its OWN
   * counters, incremented at the LLM boundary once per actual router call — a
   * package total is never divided by a route count, and no route's
   * `generation_calls` is ever assumed to be 1.
   */
  route_results: StructuredContentRouteResult[];
}

/**
 * One route's measured generation ownership.
 *
 * `repair_attempts` is the deterministic image of `repaired_route_ids`: the
 * orchestrator gives a route exactly one bounded repair and a second failure is
 * terminal, so a route that appears in `repaired_route_ids` had exactly one
 * repair and a route that does not had none. `generation_calls` is measured
 * independently, and `assertRouteAccounting` refuses to report the pair unless
 * they agree (`generation_calls === repair_attempts + 1`).
 */
export interface StructuredContentRouteResult {
  route_id: string;
  path: string;
  generation_calls: number;
  repair_attempts: number;
  semantic_validation_calls: number;
  schema_failure_count: number;
  /**
   * True when the route was resumed: its counters then describe the request
   * that accepted it, not this run, which spent nothing on it. The producer
   * always sets it; evidence written before resume existed omits it, which
   * means not resumed.
   */
  resumed?: boolean;
}

export interface StructuredContentResult {
  artifact: StructuredContentPackageArtifact;
  evidence: StructuredContentEvidence;
}

/**
 * Produce the sealed package. Use `createStructuredContentPackageWithEvidence`
 * when the caller also needs measured run evidence (the seam proof does).
 */
/**
 * Producer dependencies. `resume` defaults to the file store; pass `false` to
 * disable resume for one call.
 */
export interface StructuredContentDeps {
  llm?: BuildIntelligenceLlm;
  recorder?: LlmRunRecorder;
  resume?: StructuredContentResumeStore | false;
  now?: () => Date;
  /**
   * The judge enforcement for this call. The API passes the configured
   * `SEO_BOT_JUDGE_ENFORCEMENT` (judgeEnforcement()); absent, it is advisory.
   */
  judgeEnforcement?: JudgeEnforcement;
}

export async function createStructuredContentPackage(
  request: StructuredContentRequest,
  deps: StructuredContentDeps = {},
): Promise<StructuredContentPackageArtifact> {
  return (await createStructuredContentPackageWithEvidence(request, deps)).artifact;
}

export async function createStructuredContentPackageWithEvidence(
  request: StructuredContentRequest,
  deps: StructuredContentDeps = {},
): Promise<StructuredContentResult> {
  // ── Lineage first: reject a tampered/invalid/foreign contract BEFORE any
  //    LLM spend. Integrity, identity, and structure are all checked here.
  assertContractUsable(request);
  // Question evidence is refused before any spend when it could pass an
  // unobserved question off as observed (F-005, F-008).
  const questionEvidence = questionEvidenceFromBlueprint(request.seo_content_blueprint?.payload);

  const llm = deps.llm ?? getDeepSeekBuildIntelligenceLlm();
  const contract = request.page_content_contract.payload;
  // The API passes the configured mode (judgeEnforcement(), read through the
  // config gateway). A direct caller that passes none gets the default.
  const enforcement = deps.judgeEnforcement ?? DEFAULT_JUDGE_ENFORCEMENT;
  const judgeReports: JudgeReportV1[] = [];
  const contentWarnings: StructuredContentWarning[] = [];
  const acceptedMetadata: AcceptedMetadata = new Map();

  // Package totals, accumulated from the PER-ROUTE counters below — the route
  // is the unit of ownership, and these are its sum rather than its source.
  // Generation uses `schemaRepairAttempts: 0`, so each generateRoute() is
  // exactly one LLM call; the semantic-validation path counts through a wrapper
  // that injects the route's counter into content-validator's
  // executePolicyJson call.
  const generationCalls: LlmCallCounter = { value: 0 };
  const semanticValidationCalls: LlmCallCounter = { value: 0 };

  const routes: StructuredContentRoute[] = [];
  const verdicts: RouteValidationVerdict[] = [];
  const repairedRouteIds: string[] = [];
  const resumedRouteIds: string[] = [];
  const routeResults: StructuredContentRouteResult[] = [];
  const faqProvenanceByRoute: RouteFaqProvenance[] = [];
  let schemaFailureCount = 0;
  // Copy already accepted on earlier routes of this package. Generation is
  // sequential per route, so each route is checked against everything before it.
  const accepted: ContentUnit[] = [];
  // Spec-authored facts the request carries: exempt from cross-route rules (D6a).
  const specFacts = requestSpecFacts(contract.routes);
  const resume = deps.resume === false ? null : (deps.resume ?? fileStructuredContentResumeStore());
  const now = deps.now ?? (() => new Date());
  sweepExpiredResume(resume, now());
  const contractRef = refForArtifact(request.page_content_contract);
  // Record digests of the routes accepted so far, in contract order: a
  // resumed route must have been accepted after exactly these.
  const acceptedRecordDigests: string[] = [];

  for (const [position, contractRoute] of contract.routes.entries()) {
    const lookup = {
      contract_payload_digest: contractRef.payload_digest,
      route_id: contractRoute.route_id,
      path: contractRoute.path,
      position,
      prior_digest: priorDigest(acceptedRecordDigests),
      requirements_digest: routeRequirementsDigest(contractRoute, contract, enforcement),
    };
    const stored = resume
      ? resumedRoute(
          resume,
          lookup,
          contractRoute,
          accepted,
          now(),
          specFacts,
          renderedRuleInputsFor(contract, contractRoute.route_id),
          contract.routes,
        )
      : null;
    let produced: ProducedRoute;
    if (stored) {
      produced = stored.produced;
      judgeReports.push(
        buildSemanticJudgeReport({
          build_id: request.build_id,
          route: produced.route,
          contract_route: contractRoute,
          contract_payload_digest: contractRef.payload_digest,
          enforcement,
          outcome: {
            status: "not_run",
            reason:
              "route resumed from an earlier request for the same contract; it was judged by that request and this run made no call",
          },
        }),
      );
      acceptedRecordDigests.push(stored.record.record_digest);
      resumedRouteIds.push(contractRoute.route_id);
    } else {
      try {
        produced = await produceRoute({
          llm,
          request,
          contractRoute,
          accepted,
          recorder: deps.recorder,
          enforcement,
          contractPayloadDigest: contractRef.payload_digest,
        });
      } catch (error) {
        // A typed content failure carries everything judged so far: the
        // earlier routes' reports and warnings, then the failing route's.
        if (
          error instanceof ContentRequirementUnsatisfiedError ||
          error instanceof StructuredContentShapeError
        ) {
          error.structured_content_report = {
            schema: STRUCTURED_CONTENT_REPORT_SCHEMA,
            judge_enforcement: enforcement,
            judge_reports: [
              ...judgeReports,
              ...(error.structured_content_report?.judge_reports ?? []),
            ],
            content_warnings: [...contentWarnings],
          };
        }
        throw error;
      }
      judgeReports.push(...produced.judge_reports);
      acceptedRecordDigests.push(
        persistAcceptedRoute(
          resume,
          {
            contract_artifact_id: contractRef.artifact_id,
            ...lookup,
            route: produced.route,
            verdict: produced.verdict,
            repaired: produced.repaired,
            generation_calls: produced.generation_calls,
            semantic_validation_calls: produced.semantic_validation_calls,
            schema_failure_count: produced.schema_failure_count,
          },
          now(),
        ),
      );
    }
    for (const warning of [
      ...(produced.resolution_warnings ?? []),
      ...findContentReport(
        produced.route,
        contractRoute,
        accepted,
        specFacts,
        renderedRuleInputsFor(contract, contractRoute.route_id),
      ).warnings,
      ...sharedMetadataWarnings(produced.route, acceptedMetadata),
    ]) {
      contentWarnings.push({ route_id: contractRoute.route_id, warning });
    }
    // With its contract route, so each unit keeps its section role: an exact
    // repeat between two functional or FAQ sections is then a warning, as
    // findContentReport intends, not a finding.
    accepted.push(...contentUnits(produced.route, contractRoute));

    // Located last, in the exact copy that was accepted.
    routes.push(withContextualLinks(produced.route, contractRoute, contract.routes));
    faqProvenanceByRoute.push(faqProvenance(produced.route, questionEvidence, contractRoute));
    verdicts.push(produced.verdict);
    if (produced.repaired) repairedRouteIds.push(contractRoute.route_id);
    schemaFailureCount += produced.schema_failure_count;
    // `repaired` is authoritative and the invariant above proves at most one
    // repair per route, so the mapping is deterministic: a repaired route
    // spent exactly one repair, an unrepaired route spent none.
    const routeRepairAttempts = produced.repaired ? 1 : 0;
    assertRouteAccounting(contractRoute.route_id, produced.generation_calls, routeRepairAttempts);
    routeResults.push({
      route_id: contractRoute.route_id,
      path: contractRoute.path,
      generation_calls: produced.generation_calls,
      repair_attempts: routeRepairAttempts,
      semantic_validation_calls: produced.semantic_validation_calls,
      schema_failure_count: produced.schema_failure_count,
      resumed: stored !== null,
    });
    // Package totals are this run's calls: a resumed route spent none here.
    if (!stored) {
      generationCalls.value += produced.generation_calls;
      semanticValidationCalls.value += produced.semantic_validation_calls;
    }
  }

  const validation: StructuredContentPackageV1["validation"] = {
    seo_blueprint_passed: verdicts.every((verdict) => verdict.seo_blueprint_passed),
    contract_passed: verdicts.every((verdict) => verdict.contract_passed),
    unsupported_claims: dedupe(verdicts.flatMap((verdict) => verdict.unsupported_claims)),
    failed_requirements: dedupe(verdicts.flatMap((verdict) => verdict.failed_requirements)),
  };

  const payload: StructuredContentPackageV1 = {
    schema: WEBSITE_INTELLIGENCE_SCHEMAS.structuredContentPackage,
    page_content_contract_ref: contractRef,
    routes,
    validation,
    // Measured per-route runtime evidence, in contract route order — the
    // consumer can prove the one-bounded-repair budget without trusting the
    // clean validation block.
    route_evidence: routeResults.map((result) => ({
      route_id: result.route_id,
      repair_attempts: result.repair_attempts,
      generation_calls: result.generation_calls,
      validation_calls: result.semantic_validation_calls,
      schema_errors: result.schema_failure_count,
    })),
  };

  assertPackageLineage(payload, contract.routes, contractRef);

  const artifact = sealIntelligenceArtifact({
    artifact_type: "structured_content_package",
    client_id: request.client_id,
    build_id: request.build_id,
    producer: PRODUCER,
    input_refs: [contractRef],
    payload,
  });

  logger.info(
    {
      clientId: request.client_id,
      buildId: request.build_id,
      routes: routes.length,
      pageContentContractRef: payload.page_content_contract_ref.artifact_id,
      artifactId: artifact.artifact_id,
      repairedRoutes: repairedRouteIds.length,
      resumedRoutes: resumedRouteIds.length,
    },
    "StructuredContentPackage sealed",
  );
  // Sealed: the accepted routes are now carried by the artifact itself.
  clearResume(resume, contractRef.payload_digest);

  return {
    artifact,
    evidence: {
      route_count: routes.length,
      generation_llm_calls: generationCalls.value,
      semantic_validation_llm_calls: semanticValidationCalls.value,
      // Bounded at one per route by construction; a second failure is terminal.
      repair_attempts: repairedRouteIds.length,
      schema_failure_count: schemaFailureCount,
      repaired_route_ids: repairedRouteIds,
      resumed_route_ids: resumedRouteIds,
      judge_enforcement: enforcement,
      judge_reports: judgeReports,
      content_warnings: contentWarnings,
      faq_provenance: faqProvenanceByRoute,
      question_evidence_status: questionEvidence.status,
      route_results: routeResults,
    },
  };
}

/**
 * The rule surface a route is generated and judged against: its rendered
 * requirement checklist, the output contract, the judge's rubric and
 * enforcement (ADR-0019) and, when the contract carries them, the
 * rendered-site rules the prompt states for the route. A change to any of them
 * (a new gate vocabulary, a new presentation limit, advisory to blocking, a new
 * rule the prompt states) invalidates a stored route, so a route written
 * without an instruction, or accepted under another judge policy, is never
 * resumed into a run that differs.
 */
export function routeRequirementsDigest(
  contractRoute: PageContentContractRoute,
  contract: PageContentContractV1,
  enforcement: JudgeEnforcement = DEFAULT_JUDGE_ENFORCEMENT,
): string {
  const renderedRules = renderedSiteRulesPrompt(contract, contractRoute.route_id);
  return requirementsDigest([
    JSON.stringify(
      renderRequirementChecklist(
        routeRequirementChecklist(contractRoute),
        mechanicsTermsToAvoid(contractRoute),
        verbatimFactPlacement(contractRoute),
      ),
    ),
    STRUCTURED_CONTENT_OUTPUT_CONTRACT,
    // A route accepted under one judge policy is not reused under another:
    // an advisory acceptance can carry findings blocking mode would refuse.
    `judge:${SEMANTIC_JUDGE_RUBRIC_VERSION}:${enforcement}`,
    ...(renderedRules ? [JSON.stringify(renderedRules)] : []),
  ]);
}

/**
 * A stored accepted route, when it still describes this request and still
 * passes every deterministic gate against the routes accepted before it. The
 * judge's stored verdict is reused (it judged this exact text under this exact
 * contract); everything deterministic is re-run, so a resumed route is never
 * held to fewer checks than a fresh one. Any miss regenerates the route.
 */
function resumedRoute(
  store: StructuredContentResumeStore,
  lookup: Parameters<StructuredContentResumeStore["load"]>[0],
  contractRoute: PageContentContractRoute,
  accepted: readonly ContentUnit[],
  now: Date,
  specFacts: SpecFactIndex,
  renderedRules: RenderedContentRuleInputs,
  siteRoutes: readonly PageContentContractRoute[],
): { record: AcceptedRouteRecord; produced: ProducedRoute } | null {
  const { record, miss } = store.load(lookup, now);
  if (!record) {
    if (miss !== "absent") {
      logger.warn(
        { routeId: contractRoute.route_id, miss },
        "Stored route not resumed; regenerating",
      );
    }
    return null;
  }
  const route = record.route as StructuredContentRoute;
  const verdict = record.verdict as RouteValidationVerdict;
  // The stored verdict is the enforced one, judged when the route was
  // accepted; nothing in it is re-asked here.
  if (
    validateRouteDeterministic(route, contractRoute).length > 0 ||
    findContentFindings(route, contractRoute, accepted, specFacts, renderedRules).length > 0 ||
    contextualLinkFindings(route, contractRoute, siteRoutes).length > 0 ||
    !routePassed(route, contractRoute, verdict)
  ) {
    logger.warn(
      { routeId: contractRoute.route_id, miss: "gate_recheck_failed" },
      "Stored route no longer passes the deterministic gates; regenerating",
    );
    return null;
  }
  logger.info({ routeId: contractRoute.route_id }, "Resumed accepted route; no provider call");
  return {
    record,
    produced: {
      route,
      verdict,
      repaired: record.repaired,
      generation_calls: record.generation_calls,
      semantic_validation_calls: record.semantic_validation_calls,
      schema_failure_count: record.schema_failure_count,
      judge_reports: [],
    },
  };
}

/**
 * Persist an accepted route and return its record digest. Resume is recovery,
 * not a gate: a store that cannot write is logged and the package continues,
 * since failing a paid build over a cache write would be the opposite of
 * recovery. The chain digest still advances so later routes are keyed right.
 */
function persistAcceptedRoute(
  store: StructuredContentResumeStore | null,
  input: Parameters<StructuredContentResumeStore["save"]>[0],
  now: Date,
): string {
  if (store) {
    try {
      return store.save(input, now).record_digest;
    } catch (error) {
      logger.warn(
        { routeId: input.route_id, error: error instanceof Error ? error.message : String(error) },
        "Accepted route could not be persisted for resume",
      );
    }
  }
  return `unpersisted:${input.route_id}:${input.position}`;
}

/** Best-effort, store-wide removal of expired records (bounded disk use). */
function sweepExpiredResume(store: StructuredContentResumeStore | null, now: Date): void {
  if (!store) return;
  try {
    store.sweepExpired(now);
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "Expired resume records could not be swept",
    );
  }
}

function clearResume(store: StructuredContentResumeStore | null, contractDigest: string): void {
  if (!store) return;
  try {
    store.clear(contractDigest);
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "Resume records of a sealed package could not be deleted",
    );
  }
}

/** One route's measured outcome, owned entirely by that route. */
interface ProducedRoute {
  route: StructuredContentRoute;
  verdict: RouteValidationVerdict;
  repaired: boolean;
  generation_calls: number;
  semantic_validation_calls: number;
  schema_failure_count: number;
  /** Judge reports for the drafts this call produced (none for a resumed route). */
  judge_reports: JudgeReportV1[];
  /** Deterministic resolutions applied after the repair, recorded as warnings (LIVE-F-7). */
  resolution_warnings?: string[];
}

/** One judged draft, kept until its disposition is known. */
interface JudgedDraft {
  route: StructuredContentRoute;
  outcome: SemanticJudgeOutcome;
  findings: VerifiedJudgeFinding[];
  fedToRepair: boolean;
}

/**
 * Generate → validate → ONE bounded repair → re-validate, for a single route.
 *
 * The route is the unit of ownership, so the whole lifecycle for one route —
 * including its own call counters — lives here, and the orchestrator only
 * accumulates. A second failure after the repair is terminal: there is no
 * second repair, and the counters returned describe exactly what was spent.
 */
async function produceRoute(args: {
  llm: BuildIntelligenceLlm;
  request: StructuredContentRequest;
  contractRoute: PageContentContractRoute;
  /** Units of routes accepted earlier in this package (cross-route duplicates). */
  accepted: readonly ContentUnit[];
  recorder?: LlmRunRecorder;
  enforcement: JudgeEnforcement;
  contractPayloadDigest: string;
}): Promise<ProducedRoute> {
  const { llm, request, contractRoute, recorder, accepted, enforcement } = args;
  const specFacts = requestSpecFacts(request.page_content_contract.payload.routes);
  const renderedRules = renderedRuleInputsFor(
    request.page_content_contract.payload,
    contractRoute.route_id,
  );
  // Deterministic duplicate / copy-hygiene gate (checker parity). Its findings
  // are repair evidence alongside the verdict, and never pass through the
  // verdict's heuristic filters.
  const siteRoutes = request.page_content_contract.payload.routes;
  const contentFindings = (route: StructuredContentRoute): string[] => [
    ...findContentFindings(route, contractRoute, accepted, specFacts, renderedRules),
    ...contextualLinkFindings(route, contractRoute, siteRoutes),
  ];
  // Per-route counters. THIS route's generation spend is owned by THIS route:
  // the package total is the sum of them, never their source.
  const generationCalls: LlmCallCounter = { value: 0 };
  const validationCalls: LlmCallCounter = { value: 0 };
  const validationLlm = countingValidationLlm(llm, validationCalls, recorder);
  // Every draft that reached validation, with what the judge said about it.
  const drafts: JudgedDraft[] = [];
  const reports = (): JudgeReportV1[] =>
    drafts.map((draft) =>
      buildSemanticJudgeReport(
        {
          build_id: request.build_id,
          route: draft.route,
          contract_route: contractRoute,
          contract_payload_digest: args.contractPayloadDigest,
          enforcement,
          outcome: draft.outcome,
          verified: draft.findings,
        },
        {
          ...initialDisposition(),
          fed_to_repair: draft.fedToRepair,
          changed_anything: draft.fedToRepair,
          ...(draft.fedToRepair
            ? { change_note: "blocking findings were sent to the route's one authored repair" }
            : {}),
        },
      ),
    );
  // Every route's final text — model-authored or remediated — passes the
  // identifier guard before it is judged: a model can copy a raw fact slug
  // (`ai_revops_crm_transformation`) into prose as easily as a template could.
  // Validation of each exact text already validated for this route. The
  // verdict on a text is a function of that text and the contract, so a draft
  // identical to an earlier one (a repair that returned the same copy) reuses
  // it: the judge is never asked twice about the same text (ADR-0019).
  const validatedTexts = new Map<string, RouteValidation>();
  const validateFinalText = async (route: StructuredContentRoute): Promise<RouteValidation> => {
    scrubIdentifierFactValues(route, contractRoute.business_facts);
    // An eyebrow that reads as its section's component class or id is an
    // internal label the rendered checker fails (D3a). An eyebrow is optional
    // and comes from the producer only, so it is dropped here, before the text
    // is judged or sealed, never sent to a repair.
    const strippedEyebrows = stripInternalLabelEyebrows(route, contractRoute);
    if (strippedEyebrows.length > 0) {
      logger.info(
        { routeId: contractRoute.route_id, strippedEyebrows },
        "Dropped eyebrows that print the section's internal component name",
      );
    }
    const key = JSON.stringify(route);
    const known = validatedTexts.get(key);
    if (known) return known;
    // The duplication and copy-hygiene gate runs before the judge: a draft it
    // already fails is repaired or rejected whatever the judge says, so a
    // verdict on it would be paid for and unused (ADR-0019).
    const duplication = contentFindings(route);
    const validation = await validateRouteWithJudge(route, contractRoute, {
      clientId: request.client_id,
      buildId: request.build_id,
      llm: validationLlm,
      enforcement,
      ...(duplication.length > 0
        ? {
            skipJudge: `the draft has ${duplication.length} deterministic duplication or copy-hygiene finding(s); it is repaired or rejected without a verdict`,
          }
        : {}),
    });
    // The judged text is snapshotted: remediation edits a route in place.
    drafts.push({
      route: structuredClone(route),
      outcome: validation.judge,
      findings: validation.judge_findings,
      fedToRepair: false,
    });
    validatedTexts.set(key, validation);
    return validation;
  };
  let schemaFailureCount = 0;
  // A terminal typed failure carries this route's judge reports.
  const withReports = <E extends CarriesStructuredContentReport>(error: E): E => {
    error.structured_content_report = {
      schema: STRUCTURED_CONTENT_REPORT_SCHEMA,
      judge_enforcement: enforcement,
      judge_reports: reports(),
      content_warnings: [],
    };
    return error;
  };

  // 1. Generate prose for this route only — ONE actual call (no internal
  //    repair: this function owns the one total repair for the route).
  let schemaFailures: SchemaFailure[] = [];
  let generated: StructuredContentRoute | null = null;
  try {
    generated = await generateRoute(
      llm,
      request,
      contractRoute,
      undefined,
      generationCalls,
      recorder,
      accepted,
    );
  } catch (error) {
    // A provider/transport/budget/circuit failure is not a content-shape
    // failure: it must surface as itself (typed, at the real boundary), and
    // the route's one bounded repair is never spent on it (L2-S6-001).
    if (isTerminalLlmFailure(error)) throw error;
    schemaFailures = schemaFailureDetails(error, structuredContentRouteSchema);
    schemaFailureCount += 1;
    logger.warn(
      { routeId: contractRoute.route_id, failures: schemaFailures },
      "Route generation failed JSON/schema validation; deferring to the one route repair",
    );
  }

  // 2. Validate (deterministic, then the judge). A route that never parsed
  //    cannot be validated — its repair below is fed the schema failures.
  let verdict: RouteValidationVerdict =
    generated === null
      ? {
          route_id: contractRoute.route_id,
          contract_passed: false,
          seo_blueprint_passed: false,
          unsupported_claims: [],
          failed_requirements: [],
        }
      : (await validateFinalText(generated)).verdict;

  let firstFindings = generated === null ? [] : contentFindings(generated);
  const accept = (route: StructuredContentRoute): ProducedRoute => ({
    route,
    verdict: groundedVerdict(route, contractRoute, verdict),
    repaired: false,
    generation_calls: generationCalls.value,
    semantic_validation_calls: validationCalls.value,
    schema_failure_count: schemaFailureCount,
    judge_reports: reports(),
  });
  if (
    generated !== null &&
    firstFindings.length === 0 &&
    routePassed(generated, contractRoute, verdict, true)
  ) {
    return accept(generated);
  }

  // 2b. Findings that need no authoring are fixed deterministically, by kind
  //     change or removal only, and the draft is validated again. A draft that
  //     needed only these is accepted unrepaired: an unsupported quote is
  //     converted, never regenerated (ADR-0019).
  if (generated !== null) {
    const fixed = structuredClone(generated);
    const applied = applyKindOnlyFixes(fixed, [...verdict.failed_requirements, ...firstFindings]);
    if (applied.length > 0) {
      logger.info(
        { routeId: contractRoute.route_id, applied },
        "Applied deterministic fixes before the authored repair",
      );
      generated = fixed;
      verdict = (await validateFinalText(generated)).verdict;
      firstFindings = contentFindings(generated);
      if (firstFindings.length === 0 && routePassed(generated, contractRoute, verdict, true)) {
        return accept(generated);
      }
    }
  }

  // 3. ONE bounded repair covers a schema failure OR a content failure —
  //    never both, so a route consumes at most two generation calls. The
  //    repair prompt carries the exact failure evidence and the output
  //    contract again. Judge findings reach it only in blocking mode, and only
  //    the supported ones (ADR-0019).
  const judgeFailures = verdict.judge_failed_requirements ?? [];
  const lastDraft = drafts.at(-1);
  if (lastDraft && judgeFailures.length > 0) lastDraft.fedToRepair = true;
  logger.warn(
    {
      routeId: contractRoute.route_id,
      schemaFailures,
      failed: verdict.failed_requirements,
      judgeFailed: judgeFailures,
      unsupported: verdict.unsupported_claims,
      contentFindings: firstFindings,
    },
    "Route failed validation; running its one bounded repair",
  );
  let repaired: StructuredContentRoute;
  try {
    repaired = await generateRoute(
      llm,
      request,
      contractRoute,
      {
        schema_failures: schemaFailures,
        failed_requirements: [...verdict.failed_requirements, ...judgeFailures, ...firstFindings],
        unsupported_claims: verdict.unsupported_claims,
        ...(generated !== null
          ? {
              previous_draft: generated,
              ...sectionsToChange(contractRoute, [
                ...verdict.failed_requirements,
                ...judgeFailures,
                ...firstFindings,
                ...verdict.unsupported_claims,
              ]),
            }
          : {}),
      },
      generationCalls,
      recorder,
      accepted,
    );
  } catch (error) {
    if (isTerminalLlmFailure(error)) throw error;
    const repairFailures = schemaFailureDetails(error, structuredContentRouteSchema);
    if (repairFailures.length > 0) {
      // A repair that still violates the strict output SHAPE is terminal with
      // the typed shape error (→ 422), not a semantic failure.
      throw withReports(
        new StructuredContentShapeError(
          `Route "${contractRoute.route_id}" repair still violates the structured-content SHAPE after one bounded repair: ` +
            repairFailures.map((failure) => `${failure.path}: ${failure.message}`).join("; "),
        ),
      );
    }
    throw withReports(
      new ContentRequirementUnsatisfiedError(
        `Route "${contractRoute.route_id}" repair produced invalid content: ` +
          repairFailures.map((failure) => `${failure.path}: ${failure.message}`).join("; "),
        enforcedFailures(verdict),
        verdict.unsupported_claims,
      ),
    );
  }
  verdict = (await validateFinalText(repaired)).verdict;

  // 4. Second failure is terminal for the LLM repair path — but the
  //    deterministic remediation gets one last authority pass: scrub
  //    ungrounded credential phrases, then re-validate once. No LLM authoring,
  //    no second repair. A remediation that changed nothing is not
  //    re-validated: the verdict on that exact text is already known, and the
  //    judge is never re-asked about unchanged text (ADR-0019).
  let acceptedRoute = repaired;
  if (!routePassed(repaired, contractRoute, verdict)) {
    const before = JSON.stringify(repaired);
    const remediated = applyDeterministicRemediation(repaired, verdict, contractRoute);
    if (JSON.stringify(remediated) !== before) {
      verdict = (await validateFinalText(remediated)).verdict;
    }
    if (!routePassed(remediated, contractRoute, verdict)) {
      logger.warn(
        {
          routeId: contractRoute.route_id,
          failed: verdict.failed_requirements,
          judgeFailed: verdict.judge_failed_requirements ?? [],
          unsupported: verdict.unsupported_claims,
          routeText: collectRouteText(remediated).slice(0, 4000),
        },
        "Route terminal after one bounded repair; prose for diagnosis",
      );
      throw withReports(
        new ContentRequirementUnsatisfiedError(
          `Route "${contractRoute.route_id}" still fails validation after one bounded repair`,
          enforcedFailures(verdict),
          verdict.unsupported_claims,
        ),
      );
    }
    acceptedRoute = remediated;
  }

  // 5. Duplicate / copy-hygiene findings that survive the one repair are
  //    terminal and typed — with one deterministic last step (LIVE-F-7): when
  //    every finding left is a same-page DUPLICATE_CONTENT pair, the later,
  //    redundant unit is removed where that is safe, the result is validated
  //    again against the whole contract, and each removal is recorded as a
  //    warning. Nothing is rewritten, and a removal that would break the
  //    contract leaves the route failing exactly as before.
  const resolutionWarnings: string[] = [];
  const remaining = contentFindings(acceptedRoute);
  if (remaining.length > 0) {
    const resolution = resolveSamePageDuplicates(acceptedRoute, contractRoute, remaining);
    let resolvedRoute: StructuredContentRoute | undefined;
    if (resolution.resolved && structuredContentRouteSchema.safeParse(resolution.route).success) {
      const resolvedVerdict = (await validateFinalText(resolution.route)).verdict;
      if (
        contentFindings(resolution.route).length === 0 &&
        routePassed(resolution.route, contractRoute, resolvedVerdict)
      ) {
        resolvedRoute = resolution.route;
        verdict = resolvedVerdict;
      }
    }
    if (resolvedRoute && resolution.resolved) {
      logger.info(
        { routeId: contractRoute.route_id, removals: resolution.removals },
        "Removed same-page duplicates left after the one bounded repair",
      );
      acceptedRoute = resolvedRoute;
      resolutionWarnings.push(...resolution.removals);
    } else {
      logger.warn(
        {
          routeId: contractRoute.route_id,
          reason: resolution.resolved
            ? "the route no longer satisfies its contract once the duplicate is removed"
            : resolution.reason,
        },
        "Same-page duplicates not resolved deterministically",
      );
    }
  }
  try {
    assertNoContentFindings(contractRoute.route_id, contentFindings(acceptedRoute));
  } catch (error) {
    throw error instanceof ContentRequirementUnsatisfiedError ? withReports(error) : error;
  }
  return {
    ...(resolutionWarnings.length > 0 ? { resolution_warnings: resolutionWarnings } : {}),
    route: acceptedRoute,
    verdict: groundedVerdict(acceptedRoute, contractRoute, verdict),
    repaired: true,
    generation_calls: generationCalls.value,
    semantic_validation_calls: validationCalls.value,
    schema_failure_count: schemaFailureCount,
    judge_reports: reports(),
  };
}

/**
 * The contract sections a repair's failures point at, in contract order, read
 * from the repair evidence (the same lookup the repair instruction uses), from
 * `sections.<id>.` locations, and from a judge finding's `section "<id>"`.
 *
 * Every failure must be accounted for, or nothing is frozen: a failure that
 * names no section and is not one the instruction already lets the repair
 * touch outside the sections (metadata, FAQs, internal links) could sit in any
 * section — an unsupported claim is reported route-wide — and freezing the
 * others verbatim would forbid the repair to fix it.
 */
function sectionsToChange(
  contractRoute: PageContentContractRoute,
  failures: readonly string[],
): { sections_to_change?: string[] } {
  const known = new Set(contractRoute.sections.map((section) => section.section_id));
  const checklist = routeRequirementChecklist(contractRoute);
  const named = new Set<string>();
  for (const failure of failures) {
    // Any section may gain the sentence, whatever the target's purpose text happens to say.
    if (failure.startsWith("CONTEXTUAL_LINK: ")) return {};
    const located = new Set<string>();
    for (const item of repairEvidence([failure], checklist)) {
      for (const id of item.section_ids) located.add(id);
    }
    for (const match of failure.matchAll(/sections\.([^.\s"[\]]+)[.[]/g)) {
      if (match[1]) located.add(match[1]);
    }
    for (const match of failure.matchAll(/section "([^"]+)"/g)) if (match[1]) located.add(match[1]);
    const inSections = [...located].filter((id) => known.has(id));
    if (inSections.length === 0 && !OUTSIDE_SECTIONS.test(failure)) return {};
    for (const id of inSections) named.add(id);
  }
  const ids = contractRoute.sections
    .map((section) => section.section_id)
    .filter((id) => named.has(id));
  return ids.length > 0 ? { sections_to_change: ids } : {};
}

/** Failures the repair may fix outside the sections: metadata, FAQs, links. */
const OUTSIDE_SECTIONS = /metadata\.|\bfaqs\[|internal link/;

/** Every finding that blocks a verdict: deterministic ones, then the judge's. */
function enforcedFailures(verdict: RouteValidationVerdict): string[] {
  return [...verdict.failed_requirements, ...(verdict.judge_failed_requirements ?? [])];
}

/**
 * Duplicate / copy-hygiene findings left after the one bounded repair are
 * terminal: a typed CONTENT_REQUIREMENT_UNSATISFIED (422) carrying the exact
 * evidence. No second repair, and no silent deletion to make them pass.
 */
function assertNoContentFindings(routeId: string, findings: string[]): void {
  if (findings.length === 0) return;
  logger.warn(
    { routeId, contentFindings: findings },
    "Route still repeats or leaks content after one bounded repair",
  );
  throw new ContentRequirementUnsatisfiedError(
    `Route "${routeId}" still repeats content or describes the build after one bounded repair`,
    findings,
    [],
  );
}

/**
 * Refuse to report a route's accounting unless the two independent facts agree.
 *
 * `generation_calls` is COUNTED at the LLM boundary; `repair_attempts` is the
 * deterministic image of `repaired_route_ids`. Because generation runs with
 * `schemaRepairAttempts: 0`, a route makes exactly one call plus at most one
 * repair call — so the counted total must be `repair_attempts + 1`. Anything
 * else means the counters no longer describe the run, and the run fails rather
 * than exporting an untrue number.
 */
function assertRouteAccounting(
  routeId: string,
  generationCalls: number,
  repairAttempts: number,
): void {
  if (generationCalls !== repairAttempts + 1) {
    throw new StructuredContentRouteMismatchError(
      `route "${routeId}" made ${generationCalls} generation call(s) with ${repairAttempts} ` +
        `bounded repair(s); the one-repair invariant requires exactly ${repairAttempts + 1}`,
    );
  }
}

/**
 * The exact supplied PageContentContract is the ONLY generation authority.
 * Everything that could make it the wrong authority is rejected here, before a
 * single token is spent: tampered integrity, wrong artifact type, wrong schema,
 * a different client, a different build, or an unusable route structure.
 */
function assertContractUsable(request: StructuredContentRequest): void {
  const artifact = request.page_content_contract;
  // Throws INTEL_ARTIFACT_HASH_MISMATCH / INTEL_ARTIFACT_SCHEMA_MISMATCH.
  assertIntelligenceArtifactIntegrity(artifact);

  if (artifact.artifact_type !== "page_content_contract") {
    throw new PageContentContractInvalidError(
      `expected a page_content_contract artifact, received ${artifact.artifact_type}`,
    );
  }
  if (artifact.payload?.schema !== WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract) {
    throw new PageContentContractInvalidError(
      `unexpected PageContentContract payload schema: ${String(artifact.payload?.schema)}`,
    );
  }
  if (artifact.client_id !== request.client_id) {
    throw new PageContentContractInvalidError(
      `contract client_id "${artifact.client_id}" does not match request client_id "${request.client_id}"`,
    );
  }
  if (artifact.build_id !== request.build_id) {
    throw new PageContentContractInvalidError(
      `contract build_id "${artifact.build_id}" does not match request build_id "${request.build_id}"`,
    );
  }

  const routes = artifact.payload.routes;
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new PageContentContractInvalidError("contract declares no routes");
  }
  const seenRouteIds = new Set<string>();
  for (const route of routes) {
    if (seenRouteIds.has(route.route_id)) {
      throw new PageContentContractInvalidError(
        `duplicate route_id in contract: ${route.route_id}`,
      );
    }
    seenRouteIds.add(route.route_id);
    if (!Array.isArray(route.sections) || route.sections.length === 0) {
      throw new PageContentContractInvalidError(
        `contract route "${route.route_id}" declares no sections`,
      );
    }
    const seenSectionIds = new Set<string>();
    for (const section of route.sections) {
      if (seenSectionIds.has(section.section_id)) {
        throw new PageContentContractInvalidError(
          `duplicate section_id "${section.section_id}" in contract route "${route.route_id}"`,
        );
      }
      seenSectionIds.add(section.section_id);
    }
  }

  // An accompanying blueprint, when supplied, must belong to the same build
  // AND be the exact blueprint the contract was compiled from: the contract
  // carries that ref in inputs.seo_content_blueprint, so a stale or foreign
  // blueprint would validate prose against a strategy the contract never saw
  // (L2-S6-002).
  const blueprint = request.seo_content_blueprint;
  if (blueprint && blueprint.build_id !== request.build_id) {
    throw new PageContentContractInvalidError(
      `seo_content_blueprint build_id "${blueprint.build_id}" does not match request build_id "${request.build_id}"`,
    );
  }
  if (
    blueprint &&
    !sameArtifactRef(
      refForArtifact(blueprint),
      request.page_content_contract.payload.inputs.seo_content_blueprint,
    )
  ) {
    throw new ArtifactLineageMismatchError(
      "seo_content_blueprint is not the blueprint this PageContentContract was compiled from " +
        `(contract input ${request.page_content_contract.payload.inputs.seo_content_blueprint.artifact_id}, supplied ${blueprint.artifact_id})`,
    );
  }

  // Satisfiability (c8-live-2): a requirement that contradicts a copy rule on
  // its own route can never pass, so the route would fail after its paid call
  // and its one bounded repair. Refuse the contract here, before any spend.
  const conflicts = routes.flatMap(contractRequirementConflicts);
  if (conflicts.length > 0) {
    throw new PageContentContractInvalidError(
      `CONTENT_REQUIREMENT_CONTRADICTION: ${conflicts.length} requirement(s) no copy can satisfy: ` +
        conflicts.map(describeRequirementConflict).join("; "),
    );
  }
  // The same for a link in the copy of a page that has no copy to put it in.
  const unplaceable = routes.flatMap((route) =>
    unplaceableTargets(route).map((target) => `"${route.route_id}" to "${target}"`),
  );
  if (unplaceable.length > 0) {
    throw new PageContentContractInvalidError(
      "CONTENT_REQUIREMENT_CONTRADICTION: a contextual link needs a section of prose, and the " +
        `route has only forms, calls to action or FAQs: ${unplaceable.join("; ")}`,
    );
  }
}

/**
 * Website-Bot must be able to prove the package belongs to exactly the contract
 * it requested: identical ref, and a route set that matches one-for-one in the
 * contract's own order — no missing route, no extra route, no reordering.
 */
function assertPackageLineage(
  payload: StructuredContentPackageV1,
  contractRoutes: PageContentContractRoute[],
  contractRef: ReturnType<typeof refForArtifact>,
): void {
  if (!sameArtifactRef(payload.page_content_contract_ref, contractRef)) {
    throw new ArtifactLineageMismatchError(
      "Sealed package does not reference the exact PageContentContract supplied in the request",
    );
  }
  if (payload.routes.length !== contractRoutes.length) {
    throw new StructuredContentRouteMismatchError(
      `package has ${payload.routes.length} route(s); contract requires ${contractRoutes.length}`,
    );
  }
  for (let i = 0; i < contractRoutes.length; i++) {
    const expected = contractRoutes[i];
    const actual = payload.routes[i];
    if (!expected || !actual) {
      throw new StructuredContentRouteMismatchError(
        `Route index ${i} missing from contract or payload`,
      );
    }
    if (actual.route_id !== expected.route_id) {
      throw new StructuredContentRouteMismatchError(
        `route ${i} is "${actual.route_id}"; contract requires "${expected.route_id}"`,
      );
    }
    if (actual.path !== expected.path) {
      throw new StructuredContentRouteMismatchError(
        `route "${expected.route_id}" path "${actual.path}" does not match contract path "${expected.path}"`,
      );
    }
  }
  if (
    !payload.validation.contract_passed ||
    !payload.validation.seo_blueprint_passed ||
    payload.validation.failed_requirements.length > 0 ||
    payload.validation.unsupported_claims.length > 0
  ) {
    throw new StructuredContentRouteMismatchError(
      "refusing to seal a package whose validation block records unresolved failures",
    );
  }
}

/**
 * Generate a single route's final content from ONLY its contract route. An
 * optional `repair` payload appends the specific failures to fix — scoping the
 * repair to this route without regenerating anything that already passed.
 *
 * Always called with `schemaRepairAttempts: 0`: this function performs EXACTLY
 * ONE actual LLM call, and the orchestrator owns the one total repair per
 * route (a route can therefore never consume more than two generation calls).
 * The caller-supplied counter records the call honestly for run evidence.
 */
async function generateRoute(
  llm: BuildIntelligenceLlm,
  request: StructuredContentRequest,
  contractRoute: PageContentContractRoute,
  repair?: {
    schema_failures?: SchemaFailure[];
    failed_requirements?: string[];
    unsupported_claims?: string[];
    /** The draft that failed, when it parsed: unaffected sections stay verbatim. */
    previous_draft?: StructuredContentRoute;
    /** The sections the failures locate; absent when none could be located. */
    sections_to_change?: string[];
  },
  generationCalls?: LlmCallCounter,
  recorder?: LlmRunRecorder,
  priorUnits: readonly ContentUnit[] = [],
): Promise<StructuredContentRoute> {
  const checklist = routeRequirementChecklist(contractRoute);
  const bannedPhrases = [
    ...checklist.ungrounded_claim_tokens,
    ...checklist.ungrounded_magnitude_phrases,
  ];
  const systemPrompt =
    "You are the sole owner of final website prose for one route. Write ONLY from " +
    "the supplied contract and allowed facts. Never invent facts or claims; every " +
    "claim must be backed by an allowed fact. Never invent geography or local-area " +
    "coverage beyond the verified facts (a remote-first business makes no local " +
    "service-area claims). NEVER write the phrases 'serves the local area', " +
    "'local area', 'surrounding areas', 'near you', or 'in your area' in any " +
    "form — the grounding layer scrubs them deterministically and broken " +
    "fragments would remain. Respect forbidden claims. Never use generic " +
    "proof-signaling phrases (proven, measurable outcomes, measurable results, " +
    "immediate value, industry-leading, best-in-class, trusted by) unless a " +
    "verified fact asserts them — write concrete, specific prose about " +
    "methodology, process, and approach instead. The contract route's purpose (and " +
    "this_route_subject, built from it) is the builder's instruction for this page, " +
    "not copy: never quote or paraphrase it into the page, and never restate a " +
    "prohibition it gives (a purpose saying 'No live demo claim' means: write nothing " +
    "about a live demo). Cover the " +
    "required topics, answer the required questions, and satisfy the proof " +
    "requirements. THE requirement_checklist IS WHAT THE VALIDATOR CHECKS, word for " +
    "word: follow every instruction in it literally. 'Exact phrases' and 'exact words' " +
    "must appear as written (case-insensitive) — never a synonym, paraphrase or " +
    "variant (a required 'Relationship graph' is not satisfied by 'relationship " +
    "intelligence', and a required word 'availability' is not satisfied by " +
    "'available'). When a proof requirement cannot be backed by an allowed fact " +
    "(quantifiable achievements, third-party validation, or credentials the contract " +
    "does not support), satisfy it with an honest methodological or commitment " +
    "statement — never fabricate the proof itself. " +
    "NEVER write any of these phrases — the grounding layer removes them " +
    "deterministically and broken fragments would remain: " +
    `${bannedPhrases.join(", ")}. ` +
    "If a concept needs expression, write a complete grammatical sentence that " +
    "avoids the banned wording entirely. Produce a metadata title and " +
    "description that satisfy their " +
    "requirements. Produce exactly one section object per contract section_id (same " +
    "ids), plus faqs, internal links (including every required internal-link target), " +
    "and schema_content_inputs.\n\n" +
    STRUCTURED_CONTENT_OUTPUT_CONTRACT;

  const repairBlock = repair
    ? {
        repair_instructions: {
          note:
            "Your previous output failed validation. Fix ONLY the items below; " +
            "keep everything else compliant. Any unsupported claims below are BANNED " +
            "phrases: you MUST remove them completely — do not rephrase them, do not " +
            "include them in any form, in any section, FAQ, title, or description. " +
            "When removing a banned phrase, REWRITE the whole sentence so it stays " +
            "complete and grammatical — never leave fragments like 'fully and " +
            "available' or 'for a .' behind. Never reintroduce 'serves the local " +
            "area', 'surrounding areas', or any local-service phrasing.",
          schema_failures: repair.schema_failures ?? [],
          ...(repair.previous_draft
            ? {
                previous_draft: repair.previous_draft,
                ...(repair.sections_to_change
                  ? {
                      sections_to_change: repair.sections_to_change,
                      keep_verbatim:
                        "Return every section whose section_id is NOT in sections_to_change exactly " +
                        "as it is in previous_draft: same heading, blocks and words. Change only the " +
                        "listed sections, plus metadata, faqs or internal links where a failure names them.",
                    }
                  : {
                      keep_verbatim:
                        "Start from previous_draft and change only what the failures below require.",
                    }),
              }
            : {}),
          failed_requirements: repair.failed_requirements ?? [],
          remove_or_support_unsupported_claims: repair.unsupported_claims ?? [],
          repair_evidence: repairEvidence(
            [...(repair.failed_requirements ?? []), ...(repair.unsupported_claims ?? [])],
            checklist,
            repair.previous_draft,
          ),
        },
      }
    : {};

  let userPrompt = JSON.stringify(
    {
      contract_route: contractRoute,
      required_internal_link_targets: contractRoute.internal_link_requirements.map(
        (link) => link.target_route_id,
      ),
      required_section_ids: contractRoute.sections.map((section) => section.section_id),
      requirement_checklist: renderRequirementChecklist(
        checklist,
        mechanicsTermsToAvoid(contractRoute),
        verbatimFactPlacement(contractRoute),
      ),
      ...earlierRouteCopy(
        priorUnits,
        requestSpecFacts(request.page_content_contract.payload.routes),
      ),
      ...routeSpecificFraming(contractRoute, earlierContractRoutes(request, contractRoute)),
      ...renderedSiteRulesBlock(request.page_content_contract.payload, contractRoute.route_id),
      ...observedQuestionsPromptBlock(
        questionEvidenceFromBlueprint(request.seo_content_blueprint?.payload),
        contractRoute.route_id,
      ),
      ...repairBlock,
    },
    null,
    2,
  );
  if (repair) {
    // The repair prompt carries the exact output contract again — the model is
    // never asked to "fix" an output it was never taught the shape of.
    userPrompt += `\n\n---\nThe exact output contract again:\n${STRUCTURED_CONTENT_OUTPUT_CONTRACT}`;
  }

  return llm.executePolicyJson("STRUCTURED_CONTENT_GENERATION", {
    clientId: request.client_id,
    buildId: request.build_id,
    module: "build-intelligence",
    purpose: `structured-content:${contractRoute.route_id}`,
    systemPrompt,
    userPrompt,
    schemaRepairAttempts: 0,
    callCounter: generationCalls,
    recorder,
    validate: (value) =>
      dropImpossibleLinks(
        reconcileStructuredRoute(value, contractRoute),
        contractRoute,
        knownRoutes(request.page_content_contract.payload.routes),
      ),
  });
}

/**
 * Character budget for the exact earlier-route sentences shown to the model.
 * Sentences are shown whole (a truncated sentence cannot be avoided exactly);
 * when the budget runs out the oldest are omitted and counted.
 */
const EARLIER_COPY_BUDGET_CHARS = 24_000;

const quoteList = (values: readonly string[]): string =>
  values.map((value) => JSON.stringify(value)).join(", ");

/**
 * Build-mechanics vocabulary the copy-hygiene gate (content-duplication.ts)
 * rejects unless a verified fact uses the term — the same filter it applies.
 */
export function mechanicsTermsToAvoid(contractRoute: PageContentContractRoute): string[] {
  // The gate's own list (AUD2-S7b): a term is grounded only when a fact uses
  // it as a word outside a URL. A substring test over the corpus dropped
  // "https" because the site URL contains it, so the writer was never told
  // the word the gate rejects.
  return ungroundedMechanicsTerms(contractRoute);
}

/** Plain-language instructions for one section, rendered from the checklist. */
function sectionInstructions(section: RouteRequirementChecklist["sections"][number]): string[] {
  const lines = [
    section.is_faq
      ? `This FAQ section renders the route-level faqs: its blocks plus the route's faqs (questions and answers) must together contain at least ${section.min_words} words, so give the route real faqs: ` +
        `at least ${FAQ_MIN_ITEMS} question-and-answer pairs, each question ending with "?" and each answer at least ${FAQ_ANSWER_MIN_WORDS} words, answered only from the verified facts. Never leave the faqs empty.`
      : `Write at least ${section.min_words} words of prose in this section's blocks.`,
  ];
  if (section.entities.length > 0) {
    lines.push(
      `This section's prose must contain these exact phrases (case-insensitive, no variants): ${quoteList(section.entities)}.`,
    );
  }
  for (const { topic, tokens } of section.topics) {
    lines.push(
      `Topic ${JSON.stringify(topic)}: the route's prose must contain these exact words: ${quoteList(tokens)} (as written; a longer word that contains one also counts). Put them in this section.`,
    );
  }
  for (const question of section.questions) {
    lines.push(`Answer this question in this section: ${JSON.stringify(question)}.`);
  }
  for (const proof of section.proofs) {
    lines.push(
      `Proof guidance for this section: ${JSON.stringify(proof)}. ` +
        "Address it with supporting evidence or honest methodology the verified facts allow; " +
        "never invent evidence, and never treat the instruction itself as required copy.",
    );
  }
  return lines;
}

/**
 * The forbidden-claim instruction (LIVE-F-3 ruling 4). The gate matches a
 * forbidden claim whole and regardless of negation, so "this is not a live
 * demo" fails exactly as "live demo" does; the writer is told to state the
 * business truth in other words. The one exception the gate allows is a
 * verified fact restated verbatim. Prompt guidance only: the gate and its
 * verbatim exemption do not depend on the model following it.
 */
export function forbiddenClaimInstructions(forbiddenClaims: readonly string[]): string[] {
  if (forbiddenClaims.length === 0) return [];
  return [
    `Never write these forbidden claims anywhere, not even in the negative: ${quoteList(forbiddenClaims)}. ` +
      "A sentence such as 'this is not a live demo' fails exactly as 'live demo' does. State the " +
      "business truth in other words instead ('this page shows a conceptual illustration'). The " +
      "one exception is a verified business fact quoted verbatim, as a whole sentence, word for word.",
  ];
}

/**
 * The requirement checklist in plain terms, for the generation prompt. It is
 * rendered from `routeRequirementChecklist`, which the validator also reads,
 * so every deterministic check has an instruction here.
 */
export function renderRequirementChecklist(
  checklist: RouteRequirementChecklist,
  mechanicsTerms: readonly string[] = [],
  factPlacement: readonly string[] = [],
): {
  sections: Array<{ section_id: string; instructions: string[] }>;
  route_instructions: string[];
} {
  const neverWrite = [
    ...checklist.ungrounded_claim_tokens,
    ...checklist.ungrounded_magnitude_phrases,
    ...checklist.placeholder_markers,
    ...mechanicsTerms,
  ];
  const route_instructions = [
    `Produce exactly these section_ids, in this order: ${quoteList(checklist.section_ids)}.`,
    "metadata.title and metadata.description must both be non-empty." +
      (checklist.metadata.title.length > 0
        ? ` The title must satisfy: ${quoteList(checklist.metadata.title)}.`
        : "") +
      (checklist.metadata.description.length > 0
        ? ` The description must satisfy: ${quoteList(checklist.metadata.description)}.`
        : ""),
    `Never write any of these words or phrases anywhere (title, sections, faqs, links): ${quoteList(neverWrite)}.`,
    ...forbiddenClaimInstructions(checklist.forbidden_claims),
    checklist.verified_numbers.length > 0
      ? `A number in any claim about years, projects, clients, team size, response time, warranty term, price, rating or founding year must be one of: ${quoteList(checklist.verified_numbers)}.`
      : "Do not state any number of years, projects, clients, staff, response time, warranty term, price, rating or founding year: no verified fact supplies one.",
    "Never repeat a paragraph, list item or FAQ answer, and never restate a heading as body copy. " +
      "The one exception is a business fact quoted verbatim from the contract (a stage definition, " +
      "a named offer, a tagline): it may appear on several routes and must never be reworded. On " +
      "one page, quote such a fact verbatim once; anywhere else on the same page (an FAQ answer, " +
      "a list item), say it in other words.",
    "An eyebrow is optional. Never set sections[].eyebrow, or a short line of body copy, to the " +
      "section's component_class or section_id written as words (component_class " +
      '"service_overview" never becomes the eyebrow "Service Overview"): the rendered checker ' +
      "fails a section that prints its own internal name. Omit the eyebrow instead.",
    "A quote block needs an attribution naming an external person or publication that appears " +
      "in the verified business facts. Never attribute a quote to the business itself or to its " +
      `methodology, statement, philosophy or approach (never use: ${quoteList(checklist.quote_attribution.self_reference_terms)}). ` +
      "With no such source, write the words as a paragraph instead of a quote. Never invent an attribution.",
    "The rendered site fails copy that reads as navigation or filler, so: write every paragraph, " +
      "list item, subheading and eyebrow in sentence case, never as a run of capitalized labels " +
      '("Audit Map Enrich Prioritize Act Measure"); never fill a paragraph with the page\'s own link ' +
      "or button labels; never make a section heading only the business name; give the route enough " +
      "substantive copy to reach its rendered word floor; never name another client; never leave an " +
      "FAQ answer empty.",
    `Short rendered fields have word limits: every internal_links[].anchor_text at most ${checklist.presentation_limits.anchor_text} words (it is a nav label); every sections[].eyebrow at most ${checklist.presentation_limits.eyebrow} words (it renders uppercase); every sections[].cta.label at most ${checklist.presentation_limits.cta_label} words (it is a button).`,
  ];
  route_instructions.push(...factPlacement);
  if (checklist.internal_link_targets.length > 0) {
    route_instructions.push(
      `Include an internal link to each of these route ids: ${quoteList(checklist.internal_link_targets)}.` +
        (checklist.descriptive_anchors
          ? ' Each anchor_text says what that page is about; never write "click here", "learn more" or "our services" alone.'
          : ""),
    );
  }
  for (const link of checklist.contextual_links) {
    route_instructions.push(
      `Name route ${JSON.stringify(link.target_route_id)} (${link.purpose}) in the body copy: in one paragraph or ` +
        "list item of a section that is not a form, a call to action or the FAQ, write a natural sentence that says " +
        `that page's subject once, in two to ${checklist.presentation_limits.anchor_text} words, and give exactly ` +
        "those words, copied letter for letter, as the anchor_text of its internal_links entry. Those words become " +
        'the link, so the sentence must read well without one; never write "click here" or "learn more".',
    );
  }
  return {
    sections: checklist.sections.map((section) => ({
      section_id: section.section_id,
      instructions: sectionInstructions(section),
    })),
    route_instructions,
  };
}

/** One failed requirement, restated as the exact change the repair must make. */
export interface RepairEvidenceItem {
  failure: string;
  kind: string;
  section_ids: string[];
  /** The exact phrases or words the repaired prose must contain. */
  must_write: string[];
  instruction: string;
}

function sectionsRequiring(
  checklist: RouteRequirementChecklist,
  matches: (section: RouteRequirementChecklist["sections"][number]) => boolean,
): string[] {
  return checklist.sections.filter(matches).map((section) => section.section_id);
}

function inSections(sectionIds: readonly string[]): string {
  return sectionIds.length > 0 ? `in section ${quoteList(sectionIds)}` : "in the route's prose";
}

/**
 * Per failed requirement, the exact missing words/phrases and target section,
 * looked up in the same checklist the validator applies. Messages the
 * deterministic validator does not emit (the semantic judge's) pass through
 * verbatim as their own evidence — never reinterpreted.
 */
interface RepairTarget {
  sectionIds: string[];
  mustWrite: string[];
  instruction: string;
}

function entityRepair(subject: string, checklist: RouteRequirementChecklist): RepairTarget {
  const lower = subject.toLowerCase();
  const sectionIds = sectionsRequiring(checklist, (s) =>
    s.entities.some((entity) => entity.toLowerCase() === lower),
  );
  return {
    sectionIds,
    mustWrite: [subject],
    // LIVE-F-9 (c9-live-7): the writer kept the words of "security scope" but
    // apart ("scope security considerations"), which literal coverage rejects.
    instruction: `Write the exact phrase ${JSON.stringify(subject)} verbatim (case-insensitive) ${inSections(sectionIds)}, in a sentence that uses it naturally: its words together, in this order, as one phrase. The same words apart or in another order, a synonym or a variant do not count.`,
  };
}

function topicRepair(
  subject: string,
  missingTokens: readonly string[],
  checklist: RouteRequirementChecklist,
): RepairTarget {
  const lower = subject.toLowerCase();
  const sectionIds = sectionsRequiring(checklist, (s) =>
    s.topics.some((topic) => topic.topic.toLowerCase() === lower),
  );
  return {
    sectionIds,
    mustWrite: [...missingTokens],
    instruction: `Topic ${JSON.stringify(subject)} is missing these exact words: ${quoteList(missingTokens)}. Write each of them as written (a longer word that contains it also counts) ${inSections(sectionIds)}.`,
  };
}

function thinSectionInstruction(
  sectionId: string | undefined,
  checklist: RouteRequirementChecklist,
): string {
  const rules = checklist.sections.find((s) => s.section_id === sectionId);
  const minWords = rules?.min_words ?? SUBSTANCE_MIN_WORDS;
  return rules?.is_faq
    ? `FAQ section ${JSON.stringify(sectionId)}: its blocks plus the route's faqs must contain at least ${minWords} words. Add real faqs or intro prose.`
    : `Section ${JSON.stringify(sectionId)} needs at least ${minWords} words of prose in its blocks.`;
}

function presentationRepair(classified: ClassifiedRequirementFailure): RepairTarget {
  const field = classified.subject ?? "";
  const section = /^sections\.([^.]+)\./.exec(field)?.[1];
  return {
    sectionIds: section ? [section] : [],
    mustWrite: [],
    instruction: `Shorten ${field} from ${classified.word_count} words to at most ${classified.limit} words. Rewrite it as a complete short phrase with the same meaning; do not cut it off mid-phrase.`,
  };
}

function quantifiedClaimInstruction(subject: string, checklist: RouteRequirementChecklist): string {
  return checklist.verified_numbers.length > 0
    ? `Remove ${JSON.stringify(subject)} or restate it with only these verified numbers: ${quoteList(checklist.verified_numbers)}. Rewrite the sentence so it stays grammatical.`
    : `Remove ${JSON.stringify(subject)}: no verified fact supplies a number. Rewrite the sentence so it stays grammatical.`;
}

/**
 * A quote with no valid source is rewritten as a paragraph or dropped. The
 * repair never supplies an attribution: one the evidence does not contain
 * would be invented.
 */
function quoteAttributionRepair(location: string): RepairTarget {
  const section = /^sections\.([^.]+)\./.exec(location)?.[1];
  return {
    sectionIds: section ? [section] : [],
    mustWrite: [],
    instruction:
      `The quote at ${location} has no attribution the verified facts support. Rewrite it as a ` +
      `paragraph block (kind "paragraph", no attribution) in the same section, or drop it. ` +
      "Never invent or change an attribution to make a quote pass.",
  };
}

/** The exact repair for one classified failure, from the same checklist. */
function repairTarget(
  classified: ClassifiedRequirementFailure,
  checklist: RouteRequirementChecklist,
  draft?: StructuredContentRoute,
): RepairTarget {
  const subject = classified.subject ?? "";
  const sectionIds = classified.section_id ? [classified.section_id] : [];
  const only = (instruction: string): RepairTarget => ({ sectionIds, mustWrite: [], instruction });
  switch (classified.kind) {
    case "missing_entity":
      return entityRepair(subject, checklist);
    case "missing_topic":
      return topicRepair(subject, classified.missing_tokens ?? [], checklist);
    case "thin_section":
      return only(thinSectionInstruction(classified.section_id, checklist));
    case "missing_internal_link":
      return only(`Add an internal link to route id ${JSON.stringify(subject)}.`);
    case "missing_metadata":
      return only(`Write a non-empty metadata.${subject}.`);
    case "route_identity":
    case "unexpected_section":
    case "missing_section":
      return only(
        `Produce exactly these section_ids, in this order: ${quoteList(checklist.section_ids)}.`,
      );
    case "unsupported_quantified_claim":
      return only(quantifiedClaimInstruction(subject, checklist));
    case "unsupported_magnitude_claim":
    case "unsupported_credential_claim":
    case "forbidden_claim":
    case "placeholder_content":
    case "build_mechanics_in_copy":
      return only(
        `Remove every occurrence of ${JSON.stringify(subject)} and rewrite each affected sentence so it stays complete and grammatical.`,
      );
    case "presentation_limit":
      return presentationRepair(classified);
    case "unsupported_quote_attribution":
      return quoteAttributionRepair(subject);
    case "duplicate_content":
      // A same-page pair gets both locations and which one to rewrite (LIVE-F-7).
      return only(
        samePageDuplicateRepairInstruction(classified.message, draft) ?? classified.message,
      );
    case "heading_restated":
    case "internal_label":
    case "contextual_link":
    case "generic_anchor":
    case "rendered_content_rule":
      // The finding already names the exact location, the repeated text and
      // what to do; it is the evidence.
      return only(classified.message);
  }
}

export function repairEvidence(
  failures: readonly string[],
  checklist: RouteRequirementChecklist,
  draft?: StructuredContentRoute,
): RepairEvidenceItem[] {
  const evidence: RepairEvidenceItem[] = [];
  for (const failure of new Set(failures)) {
    const classified = classifyRequirementFailure(failure);
    if (!classified) {
      evidence.push({
        failure,
        kind: "semantic",
        section_ids: [],
        must_write: [],
        instruction: failure,
      });
      continue;
    }
    const target = repairTarget(classified, checklist, draft);
    evidence.push({
      failure,
      kind: classified.kind,
      section_ids: target.sectionIds,
      must_write: target.mustWrite,
      instruction: target.instruction,
    });
  }
  return evidence;
}

/**
 * The exact sentences already accepted on earlier routes of this package,
 * newest first, as a do-not-reuse list. Only units of DUPLICATE_MIN_WORDS or
 * more words are listed: shorter units are never compared, so they cannot be
 * cross-page duplicates. (QAP canary8: /crm-transformation's first draft
 * reused "/"'s four process steps and two FAQ answers.)
 */
function earlierRouteCopy(
  units: readonly ContentUnit[],
  specFacts: SpecFactIndex,
): {
  do_not_reuse_from_earlier_routes?: {
    instruction: string;
    sentences: Array<{ route_id: string; location: string; text: string }>;
    omitted_older_count?: number;
  };
} {
  // A unit that only reproduces spec-authored facts may repeat on any route
  // (D6a): it is never listed, so the model is never asked to reword a fact.
  const comparable = units.filter(
    (unit) =>
      contentWords(unit.text).length >= DUPLICATE_MIN_WORDS && !isSpecFactUnit(unit, specFacts),
  );
  if (comparable.length === 0) return {};
  const sentences: Array<{ route_id: string; location: string; text: string }> = [];
  let used = 0;
  for (const unit of [...comparable].reverse()) {
    if (used + unit.text.length > EARLIER_COPY_BUDGET_CHARS) break;
    used += unit.text.length;
    sentences.push({ route_id: unit.route_id, location: unit.location, text: unit.text });
  }
  const omitted = comparable.length - sentences.length;
  return {
    do_not_reuse_from_earlier_routes: {
      instruction:
        "These exact sentences are already published on earlier routes of this site. Do not " +
        "reuse any of them, verbatim or closely reworded: the site-quality check rejects any " +
        "paragraph, list item or FAQ answer of 8+ words that shares 60% or more of its " +
        "3-word sequences with one of these. Write sentences that belong to this route.",
      sentences,
      ...(omitted > 0 ? { omitted_older_count: omitted } : {}),
    },
  };
}

/** Contract routes generated before `current` (generation follows contract order). */
function earlierContractRoutes(
  request: StructuredContentRequest,
  current: PageContentContractRoute,
): PageContentContractRoute[] {
  const routes = request.page_content_contract.payload.routes;
  const index = routes.findIndex((route) => route.route_id === current.route_id);
  return index > 0 ? routes.slice(0, index) : [];
}

const normalizeQuestion = (question: string): string =>
  question.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Components and FAQ questions this route shares with earlier routes. The
 * spec reuses them on purpose (a process, a common question); the copy must
 * not. Each one is named so the model frames it around this route's subject.
 */
function routeSpecificFraming(
  contractRoute: PageContentContractRoute,
  earlier: readonly PageContentContractRoute[],
): {
  route_specific_framing?: {
    instruction: string;
    this_route_subject: string;
    shared_components: Array<{
      section_id: string;
      component_class: string;
      also_on_routes: string[];
    }>;
    repeated_faq_questions: Array<{ question: string; also_on_routes: string[] }>;
  };
} {
  const shared_components = contractRoute.sections
    .map((section) => ({
      section_id: section.section_id,
      component_class: section.component_class,
      also_on_routes: earlier
        .filter((route) =>
          route.sections.some((other) => other.component_class === section.component_class),
        )
        .map((route) => route.route_id),
    }))
    .filter((entry) => entry.also_on_routes.length > 0);
  const repeated_faq_questions = contractRoute.sections
    .flatMap((section) => section.content_requirements.questions)
    .map((question) => ({
      question,
      also_on_routes: earlier
        .filter((route) =>
          route.sections.some((section) =>
            section.content_requirements.questions.some(
              (other) => normalizeQuestion(other) === normalizeQuestion(question),
            ),
          ),
        )
        .map((route) => route.route_id),
    }))
    .filter((entry) => entry.also_on_routes.length > 0);
  if (shared_components.length === 0 && repeated_faq_questions.length === 0) return {};
  return {
    route_specific_framing: {
      instruction:
        "These components and FAQ questions also appear on earlier routes. Keep the structure, " +
        "never the words: tie every step, item and answer to this route's subject " +
        "(this_route_subject), so each reads as written for this page. this_route_subject is " +
        "guidance about the page's subject, never text to quote. A repeated FAQ question " +
        "gets a new answer for this route's context, never the earlier route's answer.",
      this_route_subject: `${contractRoute.purpose} (${contractRoute.search_context.primary_query})`,
      shared_components,
      repeated_faq_questions,
    },
  };
}

/**
 * Validate model output and re-assert route/section identity from the contract
 * (identity is an input, not the model's to change). Sections are returned in
 * contract order; an unexpected or missing section_id throws (→ bounded repair).
 */
function reconcileStructuredRoute(
  value: unknown,
  contractRoute: PageContentContractRoute,
): StructuredContentRoute {
  const parsed = structuredContentRouteSchema.parse(value);

  const contractSectionIds = contractRoute.sections.map((section) => section.section_id);
  const contractSet = new Set(contractSectionIds);
  const producedById = new Map(parsed.sections.map((section) => [section.section_id, section]));

  const unexpected = parsed.sections
    .map((section) => section.section_id)
    .filter((id) => !contractSet.has(id));
  if (unexpected.length > 0) {
    throw new Error(`Unexpected section_id(s) not in contract: ${unexpected.join(", ")}`);
  }
  const sections = contractSectionIds.map((id) => {
    const section = producedById.get(id);
    if (!section) throw new Error(`Missing required section_id: ${id}`);
    return section;
  });

  return { ...parsed, route_id: contractRoute.route_id, path: contractRoute.path, sections };
}

/**
 * content-validator.ts owns the semantic-validation call and is not part of
 * this change surface. This wrapper injects the PER-ROUTE actual-call counter
 * and the run recorder into its executePolicyJson call so run evidence can
 * count semantic LLM calls honestly — including any internal bounded repair the
 * validator's own default `schemaRepairAttempts: 1` may perform.
 */
function countingValidationLlm(
  llm: BuildIntelligenceLlm,
  calls: LlmCallCounter,
  recorder?: LlmRunRecorder,
): BuildIntelligenceLlm {
  const target = llm;
  return {
    async executePolicyJson(
      operation: Parameters<BuildIntelligenceLlm["executePolicyJson"]>[0],
      args: Omit<
        Parameters<BuildIntelligenceLlm["executePolicyJson"]>[1],
        "callCounter" | "recorder"
      >,
    ): Promise<unknown> {
      return target.executePolicyJson<unknown>(operation, {
        ...args,
        callCounter: calls,
        recorder,
      });
    },
  } as unknown as BuildIntelligenceLlm;
}

/**
 * Deterministic remediation — NOT an LLM call, NOT a second repair, and NEVER
 * an author. Applied after the one bounded LLM repair still fails validation,
 * it only REMOVES text:
 *
 *  a. Scrub: credential/guarantee phrases the model wrote but the verified
 *     facts do not ground, ungrounded numbers, and forbidden claims are removed
 *     from every block/FAQ/metadata text.
 *  b. Identifier guard: a business-fact value shaped like an identifier
 *     (`ai_revops_crm_transformation`) is a machine slug, not prose. The
 *     contract carries no human label for it, so it is omitted wherever the
 *     model copied it into customer-facing text.
 *
 * It no longer appends anything. Missed required topics/entities and thin
 * sections are evidence for the one bounded LLM repair (they reach it through
 * the verdict's failed_requirements); if they are still unmet afterwards the
 * route fails with ContentRequirementUnsatisfiedError instead of shipping
 * manufactured copy. The previous fact-template filler ("Regarding <labels>:
 * <business> provides <slug> services…") existed only to pass the checker and
 * leaked raw fact slugs into rendered pages (QAP canary 2026-11-21).
 *
 * The oracle's repair budget is untouched: repair_attempts stays 1 and
 * generation_calls stays 2 — no second LLM generation happens.
 */
export function applyDeterministicRemediation(
  route: StructuredContentRoute,
  verdict: RouteValidationVerdict,
  contractRoute: PageContentContractRoute,
): StructuredContentRoute {
  const corpus = buildFactCorpus(contractRoute.business_facts);
  const allowedNumbers = new Set(
    (corpus.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replaceAll(",", "")),
  );

  // a. Scrub ungrounded credential phrases from all prose (whitespace-flexible;
  //    see scrubTextSurfaces — this also covers phrases whose words straddle
  //    adjacent text fields, the escape that failed golden run #40). Only what
  //    the verdict on THIS text flags is removed. The verdict's deterministic
  //    lists are the grounding check's output for the text, so a hedged or
  //    negated mention the check accepts ("we come the same day when the
  //    schedule allows") is not scrubbed: scrubbing it left broken prose
  //    ("we come the when the schedule allows").
  const flagged = verdictFlags(verdict, contractRoute);
  if (flagged.tokens.size > 0 || flagged.numbers || flagged.forbidden.length > 0) {
    scrubTextSurfaces(route, corpus, allowedNumbers, flagged, contractRoute.business_facts);
  }

  // b. Never render an identifier-shaped fact value into prose.
  scrubIdentifierFactValues(route, contractRoute.business_facts);
  return route;
}

/**
 * Deterministic fixes for findings that need no authoring (ADR-0019). Each one
 * changes a block's kind or removes text, never adds any, and is applied before
 * the route's one authored repair, so a draft that needs only these is never
 * regenerated:
 *
 *  - An unsupported quote (an attribution the verified facts do not support)
 *    becomes a paragraph with the same text and no attribution. The repair
 *    instruction for it already allows exactly this, and never supplies an
 *    attribution, because one the evidence does not contain would be invented.
 *  - A list item that exactly repeats another unit of the same route is
 *    dropped; a list left empty is removed. A copy of an earlier route's unit
 *    is not dropped: that is content this route still has to write, and
 *    dropping it would leave the section to fail as thin instead of telling
 *    the repair what was copied.
 *
 * Returns what was applied; an empty list means the route is unchanged. The
 * caller re-validates the result, so a fix can never be the last word.
 */
export function applyKindOnlyFixes(
  route: StructuredContentRoute,
  failures: readonly string[],
): string[] {
  const applied: string[] = [];
  const quotes = new Set<string>();
  const items: Array<{ sectionId: string; block: number; item: number }> = [];
  for (const failure of failures) {
    const classified = classifyRequirementFailure(failure);
    if (classified?.kind === "unsupported_quote_attribution" && classified.subject) {
      quotes.add(classified.subject);
      continue;
    }
    const duplicate = EXACT_ITEM_DUPLICATE.exec(failure);
    if (!duplicate) continue;
    const [, sectionId, block, item, otherLocation] = duplicate;
    if (sectionId === undefined || otherLocation === undefined) continue;
    const text = blockItem(route, sectionId, Number(block), Number(item));
    const other = contentUnits(route).find((unit) => unit.location === otherLocation);
    if (text !== undefined && other && sameText(text, other.text)) {
      items.push({ sectionId, block: Number(block), item: Number(item) });
    }
  }

  for (const section of route.sections) {
    section.blocks = section.blocks.map((block, index) => {
      const location = `sections.${section.section_id}.blocks[${index}]`;
      if (block.kind !== "quote" || !quotes.has(location)) return block;
      applied.push(`${location}: unsupported quote converted to a paragraph`);
      return { kind: "paragraph", text: block.text };
    });
  }
  // Drop items from the highest index down so earlier indices stay valid.
  items.sort((a, b) => b.item - a.item);
  for (const { sectionId, block, item } of items) {
    const target = route.sections.find((section) => section.section_id === sectionId)?.blocks[
      block
    ];
    if (!target || (target.kind !== "bullets" && target.kind !== "steps")) continue;
    if (item >= target.items.length) continue;
    target.items.splice(item, 1);
    applied.push(`sections.${sectionId}.blocks[${block}].items[${item}]: exact duplicate dropped`);
  }
  for (const section of route.sections) {
    section.blocks = section.blocks.filter(
      (block) =>
        !((block.kind === "bullets" || block.kind === "steps") && block.items.length === 0),
    );
  }
  return applied;
}

const EXACT_ITEM_DUPLICATE =
  /^DUPLICATE_CONTENT: sections\.([^.]+)\.blocks\[(\d+)\]\.items\[(\d+)\] \(item\) repeats (sections\.\S+) \(/;

function blockItem(
  route: StructuredContentRoute,
  sectionId: string,
  block: number,
  item: number,
): string | undefined {
  const target = route.sections.find((section) => section.section_id === sectionId)?.blocks[block];
  return target && (target.kind === "bullets" || target.kind === "steps")
    ? target.items[item]
    : undefined;
}

function sameText(left: string, right: string): boolean {
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/[.!?;:,]+$/, "")
      .trim();
  return normalize(left) === normalize(right);
}

/** What a verdict's deterministic findings flag on one route's text. */
interface GroundingFlags {
  /** Credential/guarantee tokens and magnitude phrases it flags, lower case. */
  tokens: ReadonlySet<string>;
  /** Whether it flags any quantified (numeric) claim. */
  numbers: boolean;
  /** The contract's forbidden claims, as it spells them. */
  forbidden: readonly string[];
}

const PHRASE_CLAIM = /: unsupported (?:magnitude|credential\/guarantee) claim "([^"]*)"/;

function verdictFlags(
  verdict: RouteValidationVerdict,
  contractRoute: PageContentContractRoute,
): GroundingFlags {
  const tokens = new Set<string>();
  let numbers = false;
  for (const claim of verdict.unsupported_claims) {
    const phrase = PHRASE_CLAIM.exec(claim)?.[1];
    if (phrase !== undefined) tokens.add(phrase.toLowerCase());
    else numbers = true;
  }
  // A forbidden claim fails the route wherever it appears (golden run #55),
  // so every one the contract names is in scope; each is removed only where
  // it actually occurs.
  return { tokens, numbers, forbidden: contractRoute.forbidden_claims };
}

export { isIdentifierLikeFactValue } from "./claim-grounding.js";

/** Identifier-shaped string values among the verified facts (array entries included). */
function identifierFactValues(facts: PageContentContractRoute["business_facts"]): string[] {
  const values: string[] = [];
  for (const fact of facts) {
    const entries = Array.isArray(fact.value) ? fact.value : [fact.value];
    for (const entry of entries) {
      if (typeof entry === "string" && isIdentifierLikeFactValue(entry)) values.push(entry.trim());
    }
  }
  return [...new Set(values)].sort((left, right) => right.length - left.length);
}

/**
 * Remove identifier-shaped fact values from every author-visible surface. No
 * human label exists for them in the contract, so the value is omitted rather
 * than rewritten; whitespace left behind is collapsed.
 */
function scrubIdentifierFactValues(
  route: StructuredContentRoute,
  facts: PageContentContractRoute["business_facts"],
): void {
  const identifiers = identifierFactValues(facts);
  if (identifiers.length === 0) return;
  const pattern = new RegExp(
    String.raw`(?<![\w-])(?:${identifiers.map(escapeRegex).join("|")})(?![\w-])`,
    "gi",
  );
  for (const surface of collectTextSurfaces(route)) {
    const text = surface.read();
    if (text === undefined || !pattern.test(text)) continue;
    pattern.lastIndex = 0;
    surface.write(tidySpacing(text.replace(pattern, "")));
    pattern.lastIndex = 0;
  }
}

const CLOSING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?"]);

/**
 * Collapse the space/tab runs an omission leaves behind and drop a space that
 * now precedes closing punctuation. A single linear pass (a `/ +([.,;:!?])/`
 * regex backtracks super-linearly on long space runs, typescript:S8786).
 */
function tidySpacing(text: string): string {
  let out = "";
  for (const char of text) {
    const isGap = char === " " || char === "\t";
    if (isGap) {
      if (out.length > 0 && !out.endsWith(" ")) out += " ";
      continue;
    }
    if (CLOSING_PUNCTUATION.has(char) && out.endsWith(" ")) out = out.slice(0, -1);
    out += char;
  }
  return out.trim();
}

/** A single mutable author-visible string field of a route. */
interface TextSurface {
  read(): string | undefined;
  write(value: string): void;
}

/**
 * Every author-visible string field, in the same document order
 * `collectRouteText` flattens them. That order is what makes cross-surface
 * phrase detection faithful to the grounding check, which normalizes the
 * whole joined text into one whitespace-collapsed haystack.
 */
function collectTextSurfaces(route: StructuredContentRoute): TextSurface[] {
  const surfaces: TextSurface[] = [
    {
      read: () => route.metadata?.title,
      write: (v) => {
        if (route.metadata) route.metadata.title = v;
      },
    },
    {
      read: () => route.metadata?.description,
      write: (v) => {
        if (route.metadata) route.metadata.description = v;
      },
    },
  ];
  for (const section of route.sections ?? []) {
    surfaces.push(
      {
        read: () => section.eyebrow,
        write: (v) => {
          section.eyebrow = v;
        },
      },
      {
        read: () => section.heading,
        write: (v) => {
          section.heading = v;
        },
      },
      {
        read: () => section.subheading,
        write: (v) => {
          section.subheading = v;
        },
      },
      {
        read: () => section.cta?.label,
        write: (v) => {
          if (section.cta) section.cta.label = v;
        },
      },
      {
        read: () => section.cta?.action,
        write: (v) => {
          if (section.cta) section.cta.action = v;
        },
      },
    );
    for (const block of section.blocks ?? []) {
      if (block.kind === "paragraph" || block.kind === "quote") {
        surfaces.push({
          read: () => block.text,
          write: (v) => {
            block.text = v;
          },
        });
        if (block.kind === "quote") {
          surfaces.push({
            read: () => block.attribution,
            write: (v) => {
              block.attribution = v;
            },
          });
        }
      } else {
        block.items.forEach((_, index) => {
          surfaces.push({
            read: () => block.items[index],
            write: (v) => {
              block.items[index] = v;
            },
          });
        });
      }
    }
  }
  for (const faq of route.faqs ?? []) {
    surfaces.push(
      {
        read: () => faq.question,
        write: (v) => {
          faq.question = v;
        },
      },
      {
        read: () => faq.answer,
        write: (v) => {
          faq.answer = v;
        },
      },
    );
  }
  for (const link of route.internal_links ?? []) {
    surfaces.push({
      read: () => link.anchor_text,
      write: (v) => {
        link.anchor_text = v;
      },
    });
  }
  return surfaces;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * Length of the run at the end of `text` whose characters satisfy `matches`.
 *
 * An end-anchored quantifier such as `/[^\w\s]+$/` looks linear and is not: the
 * engine retries it from every start position, so a long tail that does not
 * match costs O(n²) (typescript:S8786). Walking backwards visits each character
 * once and stops at the first that fails.
 */
function trailingRunLength(text: string, matches: (char: string) => boolean): number {
  let length = 0;
  while (length < text.length && matches(text[text.length - 1 - length]!)) length += 1;
  return length;
}

/** Trailing punctuation run — everything that is neither a word char nor space. */
function trimTrailingPunctuation(text: string): string {
  return text.slice(0, text.length - trailingRunLength(text, (c) => !/[\w\s]/.test(c)));
}

/**
 * The number literal at the very end of `text`, or undefined. Matches what
 * `/\d[\d,]*(?:\.\d+)?$/` accepted: digits, embedded commas and at most one
 * decimal part, with the first character a digit.
 */
function trailingNumber(text: string): string | undefined {
  const run = trailingRunLength(text, (c) => /[\d,.]/.test(c));
  for (let start = text.length - run; start < text.length; start++) {
    const candidate = text.slice(start);
    if (/^\d[\d,]*(?:\.\d+)?$/.test(candidate)) return candidate;
  }
  return undefined;
}

function endsWithWord(text: string, word: string): boolean {
  const lower = text.toLowerCase();
  if (!lower.endsWith(word)) return false;
  const before = lower[lower.length - word.length - 1];
  return before === undefined || !/[a-z0-9]/.test(before);
}

function startsWithWord(text: string, word: string): boolean {
  const lower = text.toLowerCase();
  if (!lower.startsWith(word)) return false;
  const after = lower[word.length];
  return after === undefined || !/[a-z0-9]/.test(after);
}

/** Unit words whose quantified-claim patterns can straddle a surface boundary
 * ("5" at the end of one field, "years" at the start of the next). */
const QUANTIFIED_UNIT_WORDS =
  /^(?:(?:year|yr|project|job|install(?:ation)?|roof|home|customer|client|employee|crew|technician|installer)s?|properties|families|staff)\b/i;

/**
 * Scrub every text surface of a route in one pass:
 *
 *  1. Normalize whitespace (the grounding check collapses whitespace runs, so
 *     a phrase split across a line break or an NBSP is still one phrase
 *     there — and must be one phrase here).
 *  2. Remove credential/magnitude tokens the verified facts do not ground,
 *     matching token-internal spaces against ANY whitespace run and removing
 *     the maximal word containing the token (substring authority — derived
 *     forms like "certifications" cannot dodge the scrub the grounding check
 *     flags).
 *  3. Remove unverifiable quantified years (factNumbers authority).
 *  4. Cross-surface pass: a token whose words straddle two adjacent fields
 *     (golden run #40: CTA label "Get Your Free" + action "Estimate") is
 *     invisible to any per-field regex; remove the straddling words. The
 *     same class applies to "5" / "years" quantified splits.
 *
 * Empty surfaces are skipped when pairing, so an empty optional field between
 * two text-bearing fields cannot shield a straddling phrase.
 */
function scrubTextSurfaces(
  route: StructuredContentRoute,
  corpus: string,
  allowedNumbers: Set<string>,
  flagged: GroundingFlags,
  facts: PageContentContractRoute["business_facts"],
): void {
  const tokens = [...CREDENTIAL_CLAIM_TOKENS, ...MAGNITUDE_PHRASES].filter((token) =>
    flagged.tokens.has(token),
  );
  const forbidden = flagged.forbidden
    .map((phrase) => phrase.toLowerCase().replace(/\s+/g, " ").trim())
    .filter(Boolean);
  // Forbidden claims scrub unconditionally (no corpus guard) and can
  // straddle surfaces exactly like credential tokens (golden run #55:
  // "Best in Charlotte").
  const multiWordTokens = [
    ...tokens,
    ...forbidden.filter((phrase) => phrase.split(" ").length > 1),
  ];

  const surfaces = collectTextSurfaces(route);
  const values: string[] = [];
  const defined: boolean[] = [];
  for (const surface of surfaces) {
    const raw = surface.read();
    defined.push(typeof raw === "string");
    values.push(typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "");
  }
  // A surface nothing was removed from keeps its original text: whitespace
  // normalization alone is not a remediation.
  const normalized = [...values];

  for (let i = 0; i < values.length; i++) {
    if (!defined[i]) continue;
    let out = values[i] ?? "";
    const haystack = out.toLowerCase();
    for (const token of tokens) {
      // Case-insensitive guard: the replace regex is /gi but the presence
      // check must match it, or capitalized claims escape the scrub.
      if (!haystack.includes(token) || corpus.includes(token)) continue;
      const flexible = escapeRegex(token).replaceAll(" ", String.raw`\s+`);
      // Substring authority: the grounding check flags the token wherever it
      // appears as a substring, so the scrub must remove the maximal word
      // containing it — a word-bounded `\btoken\b` lets derived forms like
      // "certifications" or "recertification" survive and 422 the route
      // (golden run #41).
      out = out.replace(new RegExp(String.raw`\b[a-z0-9]*${flexible}[a-z0-9]*\b`, "gi"), " ");
    }
    // Forbidden claims: the deterministic check flags them wherever the
    // phrase appears in model-written copy; remove the same maximal-word way,
    // with NO corpus guard — a forbidden phrase is forbidden even if a fact
    // contains it (golden run #55). A surface that carries the phrase only
    // inside a verified fact restated verbatim is not touched (LIVE-F-3: the
    // gate does not flag it, and removing it would break the client's words).
    // When it does run, it rewrites model-written sentences only: a verbatim
    // fact sentence in the same field keeps the client's words (LIVE-F-5).
    for (const phrase of forbidden) {
      if (!haystack.includes(phrase)) continue;
      const exempt = verifiedFactIndexFor(facts, phrase);
      const modelWritten = withoutSpecFactSentences(out, exempt).toLowerCase();
      if (!modelWritten.includes(phrase)) continue;
      const flexible = escapeRegex(phrase).replaceAll(" ", String.raw`\s+`);
      const pattern = new RegExp(String.raw`\b[a-z0-9]*${flexible}[a-z0-9]*\b`, "gi");
      out = mapModelWrittenSentences(out, exempt, (sentence) => sentence.replace(pattern, " "));
    }
    // Number passes run only when grounding flags a quantified claim.
    if (flagged.numbers) {
      // Lifespan clauses first: "can last 30 years", "often lasting 25-30
      // years", "lifespan of 20 years". An ungrounded lifespan number can
      // never be corroborated, and removing only the number leaves broken
      // prose the semantic validator flags as "incomplete lifespan
      // information" (golden run #46: "EPDM rubber membranes can last
      // years"). Remove the WHOLE clause — verb, number, and unit — so no
      // claim-shaped residue survives.
      out = out.replace(
        /\b(?:(?:can|may|could|will|typically|often|usually|generally)\s+)?(?:lasts?|lasting|rated\s+for)\s+(?:for\s+|up\s+to\s+)?(\d+(?:-\d+)?)(?:\s*(?:to|[-–—]))?\s*(?:years?|yrs?)\b/gi,
        (match: string, num: string) => (allowedNumbers.has(num.replaceAll(",", "")) ? match : " "),
      );
      out = out.replace(
        /\b(?:lifespans?|service\s+life)\s+of\s+(\d+(?:-\d+)?)(?:\s*(?:to|[-–—]))?\s*(?:years?|yrs?)\b/gi,
        (match: string, num: string) => (allowedNumbers.has(num.replaceAll(",", "")) ? match : " "),
      );
      // Age-comparison clauses: "roof age over 20 years", "older than 20
      // years", "20+ years old". The number-only backstop below would leave
      // "age over years" residue the semantic validator flags (golden run
      // #50). Remove preposition + number + unit whole.
      out = out.replace(
        /\b(?:over|older\s+than|beyond|past|ages?\s+over|ages?\s+of)\s+(\d+(?:-\d+)?)\s*(?:years?|yrs?)\b/gi,
        (match: string, num: string) => (allowedNumbers.has(num.replaceAll(",", "")) ? match : " "),
      );
      out = out.replace(
        /\b(\d+(?:-\d+)?)\s*\+\s*(?:years?|yrs?)\s+old\b/gi,
        (match: string, num: string) => (allowedNumbers.has(num.replaceAll(",", "")) ? match : " "),
      );
      // Quantified "N years" assertions: a number the verified facts do not
      // contain can never be corroborated (factNumbers authority). Drop the
      // number, keep the unit, so the claim stops being a quantified claim.
      out = out.replace(
        /\b(\d+(?:-\d+)?)(?:\s*\+)?(?:\s*(?:to|[-–—]))?\s*(?=years?\b|yrs?\b)/gi,
        (match: string, num: string) => (allowedNumbers.has(num.replaceAll(",", "")) ? match : " "),
      );
    }
    values[i] = out.replace(/\s{2,}/g, " ").trim();
  }

  // Cross-surface pass: pair each surface with the NEXT non-empty surface.
  let prev = -1;
  for (let i = 0; i < values.length; i++) {
    if (!values[i]) continue;
    if (prev === -1) {
      prev = i;
      continue;
    }
    let leftBody = trimTrailingPunctuation(values[prev]!).trimEnd();
    let rightBody = values[i]!.replace(/^[^\w\s]+/, "").trimStart();
    let removed = false;
    for (const token of multiWordTokens) {
      // Forbidden phrases scrub unconditionally — the deterministic check
      // flags them wherever present, corpus grounding never rescues them.
      if (!forbidden.includes(token) && corpus.includes(token)) continue;
      const words = token.split(" ");
      for (let k = 1; k < words.length && !removed; k++) {
        const prefix = words.slice(0, k).join(" ");
        const suffix = words.slice(k).join(" ");
        if (endsWithWord(leftBody, prefix) && startsWithWord(rightBody, suffix)) {
          leftBody = leftBody.slice(0, leftBody.length - prefix.length).trimEnd();
          rightBody = rightBody.slice(suffix.length).trimStart();
          // The removed phrase was quantified by an adjacent number in the
          // left surface ("6 years of" | "experience serving..."): the
          // dangling number is a claim remnant — strip it too (golden run
          // #59: "6 serving Charlotte's unique weather conditions").
          // Drop a trailing "6", "6+", "1,200.5 " and the like in one linear pass.
          const tail = leftBody.trimEnd().replace(/\+$/, "");
          const dangling = trailingNumber(tail);
          leftBody = (dangling ? tail.slice(0, tail.length - dangling.length) : leftBody).trimEnd();
          removed = true;
        }
      }
    }
    if (!removed && flagged.numbers) {
      // A quantified unit can straddle the same way ("5" ends one field,
      // "years" begins the next). The number is the claim — drop it.
      const number = trailingNumber(leftBody);
      if (
        number &&
        !allowedNumbers.has(number.replaceAll(",", "")) &&
        QUANTIFIED_UNIT_WORDS.test(rightBody)
      ) {
        leftBody = leftBody.slice(0, leftBody.length - number.length).trimEnd();
        removed = true;
      }
    }
    if (removed) {
      values[prev] = leftBody;
      values[i] = rightBody;
    }
    prev = i;
  }

  surfaces.forEach((surface, index) => {
    if (defined[index] && values[index] !== normalized[index]) surface.write(values[index] ?? "");
  });
}

/** Claim grounding is deterministic authority: an "unsupported claim" is
 * defined by the facts corpus, not by model judgment. The semantic pass may
 * flag phrases the corpus actually grounds (golden run #26: "emergency
 * service"), so the pass/seal gates intersect the semantic claims with the
 * deterministic grounding result. The repair loop keeps the raw semantic
 * flags so repair feedback is never lost. */
function groundedVerdict(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  verdict: RouteValidationVerdict,
  opts: { enforceAcceptanceTests?: boolean } = {},
): RouteValidationVerdict {
  const grounding = checkRouteGrounding(route, contractRoute);
  const groundedPhrases = new Set(
    grounding.unsupportedClaims
      .map((claim: string) => /"([^"]+)"/.exec(claim)?.[1])
      .filter((phrase: string | undefined): phrase is string => Boolean(phrase)),
  );
  const unsupportedClaims = verdict.unsupported_claims.filter((claim: string) => {
    const phrase = /"([^"]+)"/.exec(claim)?.[1];
    return Boolean(phrase) && groundedPhrases.has(phrase as string);
  });
  const groundingFailurePhrases = new Set(
    grounding.failures
      .map((failure) => /"([^"]+)"/.exec(failure)?.[1])
      .filter((phrase): phrase is string => Boolean(phrase))
      .map((phrase) => phrase.toLowerCase()),
  );
  const isCoverageShaped = (failure: string): boolean =>
    /required (topic|entity)/.test(failure) ||
    failure.includes("Missing required topics") ||
    failure.includes("Missing required entities");
  const coverageLabels = (failure: string): string[] => {
    const quoted = [...failure.matchAll(/"([^"]+)"/g)]
      .map((match) => match[1])
      .filter((capture): capture is string => typeof capture === "string");
    if (quoted.length > 0) return quoted.map((label) => label.toLowerCase());
    const colon = failure.indexOf(":");
    const list = colon >= 0 ? failure.slice(colon + 1) : "";
    return list
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  };
  const acceptancePhrases = [
    ...(contractRoute.acceptance_tests ?? []),
    ...(contractRoute.sections ?? []).flatMap((section) => section.acceptance_tests ?? []),
  ]
    .map((test) => test.trim())
    .filter(Boolean);
  const isAcceptanceTestFailure = (failure: string): boolean =>
    acceptancePhrases.some((phrase) => failure.toLowerCase().includes(phrase.toLowerCase()));
  const proofPhrases = [
    ...(contractRoute.sections ?? []).flatMap((section) => section.proof_requirements ?? []),
  ]
    .map((proof) => proof.trim().toLowerCase())
    .filter(Boolean);
  const isBareProofRequirement = (failure: string): boolean => {
    const lower = failure.trim().toLowerCase();
    if (lower.startsWith("missing proof requirements")) return true;
    return proofPhrases.includes(lower);
  };
  const requirementIdPhrases = [
    ...(contractRoute.sections ?? []).flatMap(
      (section) => section.content_requirements?.requirement_ids ?? [],
    ),
  ]
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
  const isRequirementEcho = (failure: string): boolean =>
    requirementIdPhrases.includes(failure.trim().toLowerCase());
  const routeTextLower = collectRouteText(route).toLowerCase();
  const isRemediationSentenceQuote = (failure: string): boolean =>
    failure.trimStart().startsWith("Regarding ") && routeTextLower.includes(failure.toLowerCase());
  // Acceptance tests are repair-only: they are prompt instructions ("mentions
  // warranty"), not customer-facing phrases, so they cannot be token-checked
  // against prose. Proof requirements are guidance too: a bare proof phrase is
  // advisory, while a judge finding with observed evidence still vetoes.
  // Requirement ids are not assertable against prose and still veto — dropping
  // them must not flip contract_passed via allFailuresFiltered.
  const failedRequirements = verdict.failed_requirements.filter((failure) => {
    if (isCoverageShaped(failure)) {
      return coverageLabels(failure).some((label) => groundingFailurePhrases.has(label));
    }
    if (isRemediationSentenceQuote(failure)) return false;
    if (opts.enforceAcceptanceTests) return true;
    if (isBareProofRequirement(failure)) return false;
    if (isAcceptanceTestFailure(failure)) return false;
    return !isRequirementEcho(failure);
  });
  const droppedRequirementEcho = verdict.failed_requirements.some(
    (failure) => isRequirementEcho(failure) && !failedRequirements.includes(failure),
  );
  const allFailuresFiltered =
    (verdict.failed_requirements.length > 0 || verdict.unsupported_claims.length > 0) &&
    unsupportedClaims.length === 0 &&
    failedRequirements.length === 0 &&
    !droppedRequirementEcho;
  return {
    ...verdict,
    unsupported_claims: unsupportedClaims,
    failed_requirements: failedRequirements,
    contract_passed:
      (verdict.contract_passed || allFailuresFiltered) &&
      unsupportedClaims.length === 0 &&
      failedRequirements.length === 0,
  };
}

function routePassed(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  verdict: RouteValidationVerdict,
  enforceAcceptanceTests = false,
): boolean {
  // Judge findings that block (blocking mode only) are not subject to the
  // grounding filters below: they are already evidence-checked (ADR-0019).
  if ((verdict.judge_failed_requirements ?? []).length > 0) return false;
  const grounded = groundedVerdict(route, contractRoute, verdict, { enforceAcceptanceTests });
  return grounded.contract_passed && grounded.seo_blueprint_passed;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)].sort(byCodeUnit);
}

/**
 * The rendered-site rules the page-content contract carries for this route
 * (rendered-site-rules-prompt.ts), as a prompt block; empty when the contract
 * carries none, so an older contract's prompt is unchanged.
 */
function renderedSiteRulesBlock(
  contract: PageContentContractV1,
  routeId: string,
): { rendered_site_rules?: ReturnType<typeof renderedSiteRulesPrompt> } {
  const rules = renderedSiteRulesPrompt(contract, routeId);
  return rules ? { rendered_site_rules: rules } : {};
}
