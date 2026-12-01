/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * Phase 5 — Content validation (deterministic first, then semantic)
 *
 * DETERMINISTIC (zero tokens): route IDs match the contract exactly, section IDs
 * match exactly, no unexpected routes/sections, required metadata present,
 * required internal-link targets represented.
 *
 * SEMANTIC (CONTENT_VALIDATION, requiresSearch=false): an LLM judge reviews
 * topic, entity, question, proof, claim and search-intent coverage against the
 * clamped contract requirements and returns a critique (ADR-0019). Under the
 * default `advisory` enforcement it blocks nothing; under `blocking` only its
 * located, evidenced critical/major findings block.
 *
 * Every route yields an explicit verdict; the producer aggregates them into the
 * sealed `validation` block and scopes any repair to the failing route(s).
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { PageContentContractRoute, StructuredContentRoute } from "@quantum-l9/bot-interop";
import { ZodError } from "zod";
import { checkRouteGrounding } from "./claim-grounding.js";
import { type BuildIntelligenceLlm, getDeepSeekBuildIntelligenceLlm } from "./deepseek-llm.js";
import { DEFAULT_JUDGE_ENFORCEMENT, type JudgeEnforcement } from "./judge-enforcement.js";
import {
  contentValidationVerdictSchema,
  type ParsedContentValidationVerdict,
} from "./schema-guards.js";
import {
  renderBlockingJudgeFinding,
  SEMANTIC_JUDGE_CRITERIA,
  type SemanticJudgeOutcome,
  type VerifiedJudgeFinding,
  verifyJudgeFindings,
} from "./semantic-judge-report.js";

/**
 * The verdict the gates enforce for one route. `failed_requirements` and
 * `unsupported_claims` are deterministic findings only. The semantic judge's
 * critique travels in its judge report; in blocking mode its supported
 * critical/major findings are also listed in `judge_failed_requirements`
 * (ADR-0019). A record written before ADR-0019 omits the field: no judge
 * finding blocked it.
 */
export interface RouteValidationVerdict {
  route_id: string;
  contract_passed: boolean;
  seo_blueprint_passed: boolean;
  unsupported_claims: string[];
  failed_requirements: string[];
  judge_failed_requirements?: string[];
}

/**
 * Deterministic contract checks for a single generated route against its
 * contract route. Returns a list of failed-requirement strings (empty === pass).
 * Structural identity (route_id + exact section_id set) is validated here as a
 * defence-in-depth backstop even though generation already enforces it.
 */
export function validateRouteDeterministic(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
): string[] {
  return deterministicVerdict(route, contractRoute).failed_requirements;
}

/**
 * Full deterministic verdict for one route: structural contract checks plus
 * zero-token claim grounding. Unsupported factual claims are reported
 * separately from requirement failures because the sealed `validation` block
 * and the bounded repair both distinguish them.
 */
export function deterministicVerdict(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
): { failed_requirements: string[]; unsupported_claims: string[] } {
  const failures = structuralFailures(route, contractRoute);
  const grounding = checkRouteGrounding(route, contractRoute);
  return {
    failed_requirements: [...failures, ...grounding.failures],
    unsupported_claims: grounding.unsupportedClaims,
  };
}

function structuralFailures(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
): string[] {
  const failures: string[] = [];

  if (route.route_id !== contractRoute.route_id) {
    failures.push(
      `${route.route_id}: route_id does not match contract (${contractRoute.route_id})`,
    );
  }

  const contractSectionIds = contractRoute.sections.map((section) => section.section_id).sort();
  const routeSectionIds = route.sections.map((section) => section.section_id).sort();
  const contractSet = new Set(contractSectionIds);
  const routeSet = new Set(routeSectionIds);
  for (const id of routeSectionIds) {
    if (!contractSet.has(id))
      failures.push(`${route.route_id}: unexpected section_id "${id}" not in contract`);
  }
  for (const id of contractSectionIds) {
    if (!routeSet.has(id)) failures.push(`${route.route_id}: missing required section_id "${id}"`);
  }

  if (!route.metadata.title.trim()) failures.push(`${route.route_id}: missing metadata.title`);
  if (!route.metadata.description.trim())
    failures.push(`${route.route_id}: missing metadata.description`);

  const linkedTargets = new Set(route.internal_links.map((link) => link.target_route_id));
  for (const requirement of contractRoute.internal_link_requirements) {
    if (!linkedTargets.has(requirement.target_route_id)) {
      failures.push(
        `${route.route_id}: missing required internal link to "${requirement.target_route_id}"`,
      );
    }
  }

  return failures;
}

/**
 * The judge's view of one route's requirements: the clamped section
 * requirements of the PageContentContract (WBV2-012: Website-Bot's compiler
 * already removed what the facts cannot satisfy) and the route's search
 * intent. The raw `search_context.topics` and `entities` are deliberately NOT
 * sent: they re-import demands the contract filtered out, and the judge then
 * failed routes on exactly those (ADR-0019). The raw SEO blueprint route is
 * withheld for the same reason.
 */
export function judgeRequirementView(
  contractRoute: PageContentContractRoute,
): Record<string, unknown> {
  return {
    route_id: contractRoute.route_id,
    path: contractRoute.path,
    purpose: contractRoute.purpose,
    search_intent: {
      primary_intent: contractRoute.search_context.primary_intent,
      secondary_intents: contractRoute.search_context.secondary_intents,
      primary_query: contractRoute.search_context.primary_query,
    },
    forbidden_claims: contractRoute.forbidden_claims,
    // acceptance_tests are site-level acceptance criteria (post-build
    // validation), not prose coverage demands — a prose validator can never
    // meaningfully judge 'dark canvas maintained across sections', and judging
    // them failed live runs (quantumaipartners_com).
    allowed_facts: contractRoute.business_facts,
    sections: contractRoute.sections.map((section) => ({
      section_id: section.section_id,
      objective: section.objective,
      content_requirements: section.content_requirements,
      allowed_fact_ids: section.allowed_fact_ids,
      proof_requirements: section.proof_requirements,
    })),
  };
}

/**
 * The judge's reply is bounded at the source (LIVE-F-6, c9-live-6): a critique
 * with locations and reasons outgrew a 2,500-token cap on /how-it-works. The
 * bounds keep a full reply well inside the CONTENT_VALIDATION output cap
 * (deepseek-llm.ts DEFAULT_OUTPUT_TOKENS): 8 findings × ~180 tokens + 8 passes
 * × ~40 + 5 not_assessed × ~40 + envelope ≈ 2,100 tokens.
 */
export const JUDGE_MAX_FINDINGS = 8;
export const JUDGE_MAX_PASSES = 8;
export const JUDGE_MAX_NOT_ASSESSED = 5;
export const JUDGE_MAX_FIELD_WORDS = 40;

const JUDGE_SYSTEM_PROMPT =
  "You are a strict SEO content QA reviewer. Judge ONLY whether the generated content " +
  "satisfies the contract route's section requirements: required topics covered, entities " +
  "handled, questions answered, proof requirements respected, search intent aligned, and no " +
  "unsupported or forbidden claims. A claim is unsupported if it is not backed by an allowed " +
  "fact. A proof requirement is satisfied by honest methodological or commitment content when " +
  "no allowed fact supports factual proof — never require fabricated metrics, clients or " +
  "credentials. Do not rewrite content. Judge only the requirements given; do not invent new ones.\n\n" +
  "Report a critique, not a bare verdict. For EVERY problem add one entry to findings with: " +
  `criterion (one of ${SEMANTIC_JUDGE_CRITERIA.join(", ")}); ` +
  "section_id (a section_id from the contract route, or null for metadata, faqs or links); " +
  "quoted_span (the exact words from generated_route that show the problem, copied verbatim, " +
  "or null when the problem is something missing); requirement_id (the contract " +
  "requirement_id that is not met, or null); observed (what you saw); reason (why it fails " +
  "the requirement); severity (critical, major, minor or info); confidence (0 to 1); and " +
  "suggested_direction (content when the prose should change, spec when the contract asks " +
  "for something the facts cannot support, gate when this check itself is wrong, template " +
  "otherwise). A finding with neither a verbatim quoted_span nor a contract requirement_id, " +
  "or with no observed evidence, is recorded as an unsupported opinion and does not count. " +
  "List what you checked and found acceptable in passes ({criterion, detail, section_id}), " +
  "and anything you could not assess in not_assessed ({what, reason}).\n\n" +
  `Keep the reply short: at most ${JUDGE_MAX_FINDINGS} findings, the most severe first ` +
  `(critical, then major, minor, info); at most ${JUDGE_MAX_PASSES} passes and ` +
  `${JUDGE_MAX_NOT_ASSESSED} not_assessed entries; quoted_span, observed and reason at most ` +
  `${JUDGE_MAX_FIELD_WORDS} words each.\n\n` +
  "Respond with ONLY a JSON object: " +
  '{"seo_blueprint_passed":bool,"contract_passed":bool,"findings":[...],"passes":[...],' +
  '"not_assessed":[...]} — no prose, no markdown fences.';

/**
 * Semantic validation for a single route (CONTENT_VALIDATION op, no search).
 * The model receives only the generated route + the clamped contract
 * requirements + the allowed facts — never raw competitor pages. It returns a
 * per-route critique (ADR-0019).
 */
export async function validateRouteSemantics(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  args: {
    clientId: string;
    buildId: string;
    llm?: BuildIntelligenceLlm;
  },
): Promise<ParsedContentValidationVerdict> {
  const llm = args.llm ?? getDeepSeekBuildIntelligenceLlm();
  const userPrompt = JSON.stringify(
    { generated_route: route, contract_route: judgeRequirementView(contractRoute) },
    null,
    2,
  );
  return llm.executePolicyJson("CONTENT_VALIDATION", {
    clientId: args.clientId,
    buildId: args.buildId,
    module: "build-intelligence",
    purpose: `content-validation:${contractRoute.route_id}:${args.buildId}`,
    systemPrompt: JUDGE_SYSTEM_PROMPT,
    userPrompt,
    validate: (value) => contentValidationVerdictSchema.parse(value),
  });
}

/**
 * Provider, budget and configuration faults: not evidence about the judge's
 * reply, so they surface as themselves in both modes (detected by name so this
 * module imports nothing from the router). A reply that came back but could
 * not be parsed or validated is something else: an unusable verdict.
 */
const JUDGE_TERMINAL_FAILURE_NAMES = new Set([
  "ProviderRequestError",
  "CircuitOpenError",
  "BudgetExhaustedError",
  "BudgetReservationError",
  "DailyBudgetExhaustedError",
  "UnsupportedCapabilityCombinationError",
  "TaskValidationError",
  "UnsafeImageUrlError",
  "DeepSeekTransportError",
  "DeepSeekBlankReplyError",
  "SpendLedgerIoError",
  "DeepSeekProviderConfigInvalidError",
  "DeepSeekOutputTruncatedError",
  "LlmOutputTruncatedError",
]);

/**
 * Judge-call failures that, under advisory enforcement, are evidence about the
 * judge and not about the run (LIVE-F-6, c9-live-6): a truncated reply (never
 * parsed or repaired, only recorded), a transport failure after its bounded
 * retries, a blank reply (by error code). In advisory mode the route proceeds on the
 * deterministic gates' verdict and the judge report records an inconclusive
 * result with the exact reason. Budget, spend-ledger, configuration and
 * circuit-breaker faults stop the run in both modes, and blocking mode
 * surfaces every one of these as today.
 */
const ADVISORY_SAFE_JUDGE_FAILURE_CODES: ReadonlySet<string> = new Set([
  "LLM_OUTPUT_TRUNCATED",
  "DEEPSEEK_TRANSPORT_ERROR",
  "DEEPSEEK_BLANK_REPLY",
]);

/**
 * Discriminated by the error's code, never its class name: the base
 * ProviderRequestError (code PROVIDER_NOT_CONFIGURED) is also what a missing
 * API key throws, and a configuration fault (missing key, unknown model,
 * invalid provider profile) must fail loudly in both modes.
 */
function isAdvisorySafeJudgeFailure(error: unknown): error is Error & { code: string } {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && ADVISORY_SAFE_JUDGE_FAILURE_CODES.has(code);
}

function isUnusableJudgeReply(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (JUDGE_TERMINAL_FAILURE_NAMES.has(error.name)) return false;
  return error instanceof ZodError || /did not return valid JSON/.test(error.message);
}

/** A route's validation: the verdict the gates enforce, and what the judge said. */
export interface RouteValidation {
  verdict: RouteValidationVerdict;
  judge: SemanticJudgeOutcome;
  /** The judge's findings, verified against this route (empty unless it replied). */
  judge_findings: VerifiedJudgeFinding[];
}

/**
 * Full per-route validation. Deterministic checks run first and are the only
 * checks that block in advisory mode; a route that fails them is not sent to
 * the judge (it is repaired or rejected regardless, and a verdict on it would
 * be paid for and unused). `skipJudge` names any other reason not to ask (a
 * deterministic finding the caller holds, such as a cross-route duplicate).
 *
 * The judge is then asked once. Its reply never clears a deterministic
 * failure. In blocking mode its supported critical/major findings (ADR-0019)
 * become `judge_failed_requirements`; in advisory mode they block nothing. A
 * reply that cannot be parsed or validated (after the client's own schema
 * retry) is recorded as an unusable, inconclusive verdict and blocks nothing.
 */
export async function validateRouteWithJudge(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  args: {
    clientId: string;
    buildId: string;
    llm?: BuildIntelligenceLlm;
    enforcement: JudgeEnforcement;
    skipJudge?: string;
  },
): Promise<RouteValidation> {
  const deterministic = deterministicVerdict(route, contractRoute);
  if (deterministic.failed_requirements.length > 0 || deterministic.unsupported_claims.length > 0) {
    return {
      verdict: {
        route_id: contractRoute.route_id,
        contract_passed: false,
        seo_blueprint_passed: false,
        unsupported_claims: deterministic.unsupported_claims,
        failed_requirements: deterministic.failed_requirements,
      },
      judge: {
        status: "not_run",
        reason:
          "the draft failed deterministic checks; it is repaired or rejected without a verdict",
      },
      judge_findings: [],
    };
  }
  const passing: RouteValidationVerdict = {
    route_id: contractRoute.route_id,
    contract_passed: true,
    seo_blueprint_passed: true,
    unsupported_claims: [],
    failed_requirements: [],
  };
  if (args.skipJudge) {
    return {
      verdict: passing,
      judge: { status: "not_run", reason: args.skipJudge },
      judge_findings: [],
    };
  }

  let reply: ParsedContentValidationVerdict;
  try {
    reply = await validateRouteSemantics(route, contractRoute, args);
  } catch (error) {
    if (isUnusableJudgeReply(error)) {
      return {
        verdict: passing,
        judge: {
          status: "unusable",
          reason: error instanceof Error ? error.message : String(error),
        },
        judge_findings: [],
      };
    }
    if (args.enforcement === "advisory" && isAdvisorySafeJudgeFailure(error)) {
      return {
        verdict: passing,
        judge: {
          status: "unusable",
          reason:
            `the judge call failed and advisory enforcement does not stop the route; it ` +
            `proceeds on the deterministic gates' verdict (${error.name}, ${error.code}): ${error.message}`,
        },
        judge_findings: [],
      };
    }
    throw error;
  }
  const findings = verifyJudgeFindings(reply, route, contractRoute, args.enforcement);
  const blocking =
    args.enforcement === "blocking"
      ? findings
          .filter((entry) => entry.blocks_in_blocking_mode)
          .map((entry) => renderBlockingJudgeFinding(entry.finding))
      : [];
  return {
    verdict:
      blocking.length > 0
        ? { ...passing, seo_blueprint_passed: false, judge_failed_requirements: blocking }
        : passing,
    judge: { status: "replied", reply },
    judge_findings: findings,
  };
}

/** The enforced verdict only (callers that do not need the judge's critique). */
export async function validateRoute(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  args: {
    clientId: string;
    buildId: string;
    llm?: BuildIntelligenceLlm;
    enforcement?: JudgeEnforcement;
  },
): Promise<RouteValidationVerdict> {
  return (
    await validateRouteWithJudge(route, contractRoute, {
      ...args,
      enforcement: args.enforcement ?? DEFAULT_JUDGE_ENFORCEMENT,
    })
  ).verdict;
}
