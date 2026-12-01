/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Semantic-judge enforcement and the evidence-bound judge (ADR-0019; campaign 8
 * lane SB-2b, operator decisions D7 and D8).
 *
 * Every run goes through the real build-intelligence DeepSeek client on a fake
 * transport, so call counting, schema retries and attempt recording are the
 * production code paths. Route prose is the recorded thin-facts reply set
 * (fixtures/thin-facts-plumbing.*); no reply is tuned to the validator.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
  validateJudgeReport,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JUDGE_MAX_FINDINGS,
  validateRouteWithJudge,
} from "../../src/build-intelligence/content-validator.js";
import {
  BudgetExhaustedError,
  createDeepSeekBuildIntelligenceLlm,
  DEFAULT_OUTPUT_TOKENS,
} from "../../src/build-intelligence/deepseek-llm.js";
import {
  _resetRunEvidenceStore,
  _setRunEvidenceStateRootForTests,
  getRunLlmAudit,
  recordStructuredContentLeg,
} from "../../src/build-intelligence/run-evidence-store.js";
import { runIdFor } from "../../src/build-intelligence/run-llm-audit.js";
import type { ContentValidationVerdict } from "../../src/build-intelligence/schema-guards.js";
import {
  ContentRequirementUnsatisfiedError,
  createStructuredContentPackageWithEvidence,
  type StructuredContentDeps,
} from "../../src/build-intelligence/structured-content.js";
import { fileStructuredContentResumeStore } from "../../src/build-intelligence/structured-content-resume.js";
import { LlmOutputTruncatedError } from "../../src/services/llm-parse.js";
import { LlmRunRecorder } from "../../src/services/llm-run-recorder.js";
import { completionResponse, fakeDeepSeekLlm } from "./fixtures/fake-deepseek.js";
import { THIN_FACTS_CONTRACT, THIN_FACTS_REPLIES } from "./fixtures/thin-facts-plumbing.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const CLIENT = "harbor-lane";
const BUILD = "build-sb2b";

function contractFor(routes: PageContentContractRoute[]): PageContentContractArtifact {
  const ref = {
    artifact_type: "website_build_blueprint" as const,
    artifact_id: "x",
    payload_digest: "y",
  };
  const payload: PageContentContractV1 = {
    schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
    compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
    inputs: {
      website_build_blueprint: ref,
      seo_content_blueprint: { ...ref, artifact_type: "seo_content_blueprint" },
      business_facts_digest: "abc",
    },
    routes,
  } as PageContentContractV1;
  return sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: CLIENT,
    build_id: BUILD,
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload,
  });
}

const FIRST_ROUTE = THIN_FACTS_CONTRACT[0] as PageContentContractRoute;
const FIRST_REPLY = THIN_FACTS_REPLIES[0] as StructuredContentRoute;

/** A span copied from the first recorded reply's first prose block. */
function firstProseSpan(): { section_id: string; span: string } {
  for (const section of FIRST_REPLY.sections) {
    for (const block of section.blocks) {
      if (block.kind === "paragraph") {
        return {
          section_id: section.section_id,
          span: block.text.split(" ").slice(0, 5).join(" "),
        };
      }
    }
  }
  throw new Error("fixture has no paragraph");
}

const PASS: ContentValidationVerdict = {
  seo_blueprint_passed: true,
  contract_passed: true,
  passes: [{ criterion: "search_intent", detail: "the copy says what the business does" }],
};

function evidencedObjection(overrides: Record<string, unknown> = {}): ContentValidationVerdict {
  const { section_id, span } = firstProseSpan();
  return {
    seo_blueprint_passed: false,
    contract_passed: false,
    findings: [
      {
        criterion: "search_intent",
        section_id,
        quoted_span: span,
        observed: "the opening line names the business before the service the visitor searched for",
        reason: "the primary query is a service query",
        severity: "major",
        confidence: 0.7,
        suggested_direction: "content",
        ...overrides,
      },
    ],
  };
}

const BARE_FALSE: ContentValidationVerdict = {
  seo_blueprint_passed: false,
  contract_passed: false,
  unsupported_claims: [],
  failed_requirements: [],
};

const GENERATION_SYSTEM = "You are the sole owner of final website prose";

function reviseFirstParagraph(route: StructuredContentRoute): void {
  for (const section of route.sections) {
    for (const block of section.blocks) {
      if (block.kind === "paragraph") {
        block.text += " Call to arrange a visit.";
        return;
      }
    }
  }
}

/**
 * A fake model: generation returns the recorded reply for the requested route;
 * the judge returns `judge(callIndex)` (an object, or a raw string to send).
 */
function fakeModel(judge: (call: number) => unknown, ledgerDir: string) {
  const prompts = { judge: [] as string[], generation: [] as string[] };
  let judgeCalls = 0;
  const fake = fakeDeepSeekLlm(({ system, user }) => {
    if (system.startsWith(GENERATION_SYSTEM)) {
      prompts.generation.push(user);
      const routeId = (
        JSON.parse(user.split("\n\n---\n")[0] as string) as {
          contract_route: { route_id: string };
        }
      ).contract_route.route_id;
      const index = THIN_FACTS_CONTRACT.findIndex((route) => route.route_id === routeId);
      const reply = structuredClone(THIN_FACTS_REPLIES[index]) as StructuredContentRoute;
      // A repair rewrites the copy: the judge is never re-asked about
      // identical text, so an unchanged repair would carry the first verdict.
      if (user.includes("repair_instructions")) reviseFirstParagraph(reply);
      return reply;
    }
    prompts.judge.push(user);
    judgeCalls += 1;
    return judge(judgeCalls);
  }, ledgerDir);
  return { ...fake, prompts, judgeCalls: () => judgeCalls };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb2b-judge-"));
  _resetRunEvidenceStore();
  _setRunEvidenceStateRootForTests(join(dir, "state"));
});
afterEach(() => {
  _setRunEvidenceStateRootForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

async function run(
  routes: PageContentContractRoute[],
  judge: (call: number) => unknown,
  deps: Partial<StructuredContentDeps> = {},
) {
  const model = fakeModel(judge, join(dir, "ledger"));
  const recorder = new LlmRunRecorder(runIdFor(CLIENT, BUILD));
  try {
    const result = await createStructuredContentPackageWithEvidence(
      { client_id: CLIENT, build_id: BUILD, page_content_contract: contractFor(routes) },
      { llm: model.llm, recorder, resume: false, ...deps },
    );
    recordStructuredContentLeg({
      client_id: CLIENT,
      build_id: BUILD,
      evidence: result.evidence,
      recorder,
    });
    // Run evidence must still validate: getRunLlmAudit is fail-closed.
    const audit = getRunLlmAudit(runIdFor(CLIENT, BUILD));
    return { ...result, audit, model };
  } finally {
    recorder.close();
  }
}

describe("advisory mode: a judge objection never fails a route (D7)", () => {
  it("seals a route the judge objects to, with the full report in run evidence and no repair spent", async () => {
    const { artifact, evidence, audit, model } = await run(
      [FIRST_ROUTE],
      () => evidencedObjection(),
      {
        judgeEnforcement: "advisory",
      },
    );
    expect(artifact.payload.routes).toHaveLength(1);
    expect(artifact.payload.validation).toMatchObject({
      contract_passed: true,
      seo_blueprint_passed: true,
      failed_requirements: [],
    });
    expect(evidence.repair_attempts).toBe(0);
    expect(model.prompts.generation).toHaveLength(1);
    expect(model.judgeCalls()).toBe(1);
    expect(evidence.judge_enforcement).toBe("advisory");
    const [report] = evidence.judge_reports ?? [];
    expect(validateJudgeReport(report).ok).toBe(true);
    expect(report?.verdict.overall).toBe("fail");
    expect(report?.findings[0]).toMatchObject({
      unsupported_opinion: false,
      severity: "major",
      suggested_direction: "content",
      location: { route: FIRST_ROUTE.path, section: firstProseSpan().section_id },
    });
    expect(report?.subject.build_id).toBe(BUILD);
    expect(report?.subject.artifacts.map((entry) => entry.artifact)).toEqual([
      `structured_content_route:${FIRST_ROUTE.route_id}`,
      "page_content_contract",
    ]);
    expect(report?.producer).toMatchObject({
      judge_id: "seo-bot.semantic-judge",
      model: { provider: "deepseek", settings: { temperature: 0 } },
    });
    expect(report?.disposition.fed_to_repair).toBe(false);
    expect(audit?.structured_content.executed).toBe(true);
  });

  it("seals the five-route thin-facts package with the judge objecting to every route", async () => {
    const { artifact, evidence, audit, model } = await run(
      THIN_FACTS_CONTRACT,
      () => evidencedObjection(),
      { judgeEnforcement: "advisory" },
    );
    expect(artifact.payload.routes.map((route) => route.route_id)).toEqual(
      THIN_FACTS_CONTRACT.map((route) => route.route_id),
    );
    expect(evidence.repair_attempts).toBe(0);
    expect(model.prompts.generation).toHaveLength(5);
    // One report per route; the quote is from route 1, so on the other routes
    // the same finding does not check out and is an unsupported opinion.
    expect(evidence.judge_reports).toHaveLength(5);
    expect(evidence.judge_reports?.[0]?.verdict.overall).toBe("fail");
    for (const report of evidence.judge_reports ?? []) {
      expect(validateJudgeReport(report).ok).toBe(true);
    }
    expect(audit?.structured_content.route_results).toHaveLength(5);
  });
});

describe("a bare false verdict is inconclusive and blocks in neither mode", () => {
  for (const judgeEnforcement of ["advisory", "blocking"] as const) {
    it(`${judgeEnforcement}: seals with no repair and records inconclusive`, async () => {
      const { evidence, audit, model } = await run([FIRST_ROUTE], () => BARE_FALSE, {
        judgeEnforcement,
      });
      expect(evidence.repair_attempts).toBe(0);
      expect(model.prompts.generation).toHaveLength(1);
      const [report] = evidence.judge_reports ?? [];
      expect(report?.verdict.overall).toBe("inconclusive");
      expect(report?.findings).toEqual([]);
      expect(report?.not_assessed.map((item) => item.what)).toContain("semantic verdict");
      expect(audit).not.toBeNull();
    });
  }
});

describe("blocking mode: only an evidenced finding blocks (D8)", () => {
  it("an evidenced finding still fails the route after its one repair, without re-asking the judge on unchanged text", async () => {
    const model = fakeModel(() => evidencedObjection(), join(dir, "ledger"));
    const error = await createStructuredContentPackageWithEvidence(
      { client_id: CLIENT, build_id: BUILD, page_content_contract: contractFor([FIRST_ROUTE]) },
      { llm: model.llm, resume: false, judgeEnforcement: "blocking" },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ContentRequirementUnsatisfiedError);
    expect((error as ContentRequirementUnsatisfiedError).failedRequirements.join(" ")).toContain(
      "semantic judge (major) search_intent",
    );
    // Initial draft + one repair, never a third generation.
    expect(model.prompts.generation).toHaveLength(2);
    // The judge is asked once per distinct text, never twice about the same
    // text: every judge prompt carries a different generated_route.
    const judged = model.prompts.judge.map((prompt) =>
      JSON.stringify((JSON.parse(prompt) as { generated_route: unknown }).generated_route),
    );
    expect(new Set(judged).size).toBe(judged.length);
    // The repair carried the evidenced finding.
    expect(model.prompts.generation[1]).toContain("the primary query is a service query");
  });

  it("an evidenced finding drives the one repair and the repaired draft seals once the judge passes it", async () => {
    const { evidence, audit } = await run(
      [FIRST_ROUTE],
      (call) => (call === 1 ? evidencedObjection() : PASS),
      { judgeEnforcement: "blocking" },
    );
    expect(evidence.repair_attempts).toBe(1);
    expect(evidence.judge_reports?.map((report) => report.verdict.overall)).toEqual([
      "fail",
      "pass",
    ]);
    expect(evidence.judge_reports?.[0]?.disposition).toMatchObject({
      fed_to_repair: true,
      changed_anything: true,
    });
    expect(audit?.structured_content.route_results[0]).toMatchObject({
      generation_calls: 2,
      repair_attempts: 1,
      semantic_validation_calls: 2,
    });
  });

  it("a quote that is not in the judged route is an unsupported opinion and does not block", async () => {
    const { evidence } = await run(
      [FIRST_ROUTE],
      () => evidencedObjection({ quoted_span: "licensed and bonded master plumbers since 1952" }),
      { judgeEnforcement: "blocking" },
    );
    expect(evidence.repair_attempts).toBe(0);
    const finding = evidence.judge_reports?.[0]?.findings[0];
    expect(finding).toMatchObject({ location: null, unsupported_opinion: true });
    expect(finding?.reason).toContain("does not occur in the judged section");
  });

  it("a finding with no observed evidence does not block", async () => {
    const { evidence } = await run([FIRST_ROUTE], () => evidencedObjection({ observed: "" }), {
      judgeEnforcement: "blocking",
    });
    expect(evidence.repair_attempts).toBe(0);
    expect(evidence.judge_reports?.[0]?.findings[0]?.unsupported_opinion).toBe(true);
  });

  it("an unsupported_claim finding never blocks: claim grounding is deterministic", async () => {
    const { evidence } = await run(
      [FIRST_ROUTE],
      () => evidencedObjection({ criterion: "unsupported_claim", severity: "critical" }),
      { judgeEnforcement: "blocking" },
    );
    expect(evidence.repair_attempts).toBe(0);
    expect(evidence.judge_reports?.[0]?.findings[0]?.unsupported_opinion).toBe(false);
  });

  it("minor and info findings are reported but do not block", async () => {
    const { evidence } = await run(
      [FIRST_ROUTE],
      () => ({
        ...evidencedObjection({ severity: "minor" }),
        seo_blueprint_passed: true,
        contract_passed: true,
      }),
      { judgeEnforcement: "blocking" },
    );
    expect(evidence.repair_attempts).toBe(0);
    expect(evidence.judge_reports?.[0]?.verdict.overall).toBe("pass");
  });
});

describe("an unusable judge reply is inconclusive, not a failure", () => {
  for (const judgeEnforcement of ["advisory", "blocking"] as const) {
    it(`${judgeEnforcement}: two schema-invalid replies seal the route and the run evidence validates`, async () => {
      const { evidence, audit, model } = await run(
        [FIRST_ROUTE],
        () => ({ verdict: "looks fine" }),
        {
          judgeEnforcement,
        },
      );
      expect(evidence.repair_attempts).toBe(0);
      // The client's own bounded schema retry ran: two judge calls, counted.
      expect(model.judgeCalls()).toBe(2);
      expect(evidence.route_results[0]?.semantic_validation_calls).toBe(2);
      const [report] = evidence.judge_reports ?? [];
      expect(report?.verdict.overall).toBe("inconclusive");
      expect(report?.not_assessed[0]?.reason).toContain("could not be used");
      expect(audit?.operations.CONTENT_VALIDATION).toHaveLength(2);
    });
  }
});

describe("review fixes: rubric vocabulary and judge policy in resume", () => {
  it("a criterion outside the rubric (a misspelled unsupported_claim) never blocks", async () => {
    const { evidence } = await run(
      [FIRST_ROUTE],
      () => evidencedObjection({ criterion: "unsupported_claims", severity: "critical" }),
      { judgeEnforcement: "blocking" },
    );
    expect(evidence.repair_attempts).toBe(0);
    expect(evidence.judge_reports?.[0]?.findings[0]?.reason).toContain("is not in the rubric");
  });

  async function partialPackage(judgeEnforcement: "advisory" | "blocking", resumeDir: string) {
    // Route 2 never parses, so the package fails after route 1 is accepted
    // and stored for resume.
    let generationsForRouteOne = 0;
    const { llm } = fakeDeepSeekLlm(
      ({ system, user }) => {
        if (!system.startsWith(GENERATION_SYSTEM)) return evidencedObjection();
        const routeId = (
          JSON.parse(user.split("\n\n---\n")[0] as string) as {
            contract_route: { route_id: string };
          }
        ).contract_route.route_id;
        if (routeId !== FIRST_ROUTE.route_id) return { not: "a route" };
        generationsForRouteOne += 1;
        const reply = structuredClone(FIRST_REPLY);
        const paragraph = reply.sections
          .flatMap((section) => section.blocks)
          .find((block) => block.kind === "paragraph");
        if (user.includes("repair_instructions") && paragraph?.kind === "paragraph") {
          paragraph.text += " Call to arrange a visit.";
        }
        return reply;
      },
      join(dir, "ledger"),
    );
    await createStructuredContentPackageWithEvidence(
      {
        client_id: CLIENT,
        build_id: BUILD,
        page_content_contract: contractFor(THIN_FACTS_CONTRACT.slice(0, 2)),
      },
      { llm, judgeEnforcement, resume: fileStructuredContentResumeStore(resumeDir) },
    ).catch(() => undefined);
    return generationsForRouteOne;
  }

  it("a route accepted under advisory is not resumed under blocking; under the same mode it is", async () => {
    const resumeDir = join(dir, "resume");
    expect(await partialPackage("advisory", resumeDir)).toBe(1);
    // Same policy: route 1 is resumed, no generation for it.
    expect(await partialPackage("advisory", resumeDir)).toBe(0);
    // Blocking: the advisory acceptance is not reused; route 1 is generated
    // again and its evidenced objection now drives the one repair.
    expect(await partialPackage("blocking", resumeDir)).toBe(2);
  });
});

describe("judge inputs: the clamped contract requirements, not the raw search context", () => {
  it("never sends search_context topics or entities to the judge", async () => {
    const route: PageContentContractRoute = {
      ...structuredClone(FIRST_ROUTE),
      search_context: {
        ...FIRST_ROUTE.search_context,
        topics: ["raw-unsatisfiable-topic"],
        entities: ["raw-unsatisfiable-entity"],
      },
    };
    const { model } = await run([route], () => PASS, { judgeEnforcement: "advisory" });
    const prompt = model.prompts.judge[0] ?? "";
    expect(prompt).not.toContain("raw-unsatisfiable-topic");
    expect(prompt).not.toContain("raw-unsatisfiable-entity");
    expect(prompt).toContain('"content_requirements"');
    expect(prompt).toContain('"primary_query"');
  });
});

/* ── LIVE-F-6 (c9-live-6): a judge CALL that fails ────────────────────────────
 * Live run c9-live-6 stopped on /how-it-works with 502 LLM_OUTPUT_TRUNCATED at
 * CONTENT_VALIDATION/initial (2500-token cap, finish_reason=length,
 * output_tokens=2500, response length=10627). Under advisory enforcement a
 * judge call that is truncated, fails its transport after the bounded
 * retries, or returns an unusable reply never fails the route: it proceeds on
 * the deterministic gates and the judge report is inconclusive with the exact
 * reason. Blocking enforcement is unchanged.
 */

/** The live judge reply: stopped at its cap, 10,627 characters, 2,500 output tokens. */
function truncatedJudgeResponse(): Response {
  return new Response(
    JSON.stringify({
      choices: [
        { finish_reason: "length", message: { content: `{"findings":[${"x".repeat(10_613)}` } },
      ],
      usage: { completion_tokens: 2500 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

type JudgeAnswer = "truncated" | "transport";

/** Generation answers from the recorded replies; the judge answers with `judge`. */
function judgeFailureClient(judge: JudgeAnswer, ledgerDir: string) {
  let judgeCalls = 0;
  const judgeMaxTokens: number[] = [];
  const transport = vi.fn((_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(init.body as string) as {
      max_tokens: number;
      messages: Array<{ role: string; content: string }>;
    };
    const system = body.messages.find((m) => m.role === "system")?.content ?? "";
    const user = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (system.startsWith(GENERATION_SYSTEM)) {
      const routeId = (
        JSON.parse(user.split("\n\n---\n")[0] as string) as { contract_route: { route_id: string } }
      ).contract_route.route_id;
      const index = THIN_FACTS_CONTRACT.findIndex((route) => route.route_id === routeId);
      return Promise.resolve(completionResponse(THIN_FACTS_REPLIES[index]));
    }
    judgeCalls += 1;
    judgeMaxTokens.push(body.max_tokens);
    if (judge === "transport")
      return Promise.resolve(new Response("upstream down", { status: 503 }));
    return Promise.resolve(truncatedJudgeResponse());
  });
  const llm = createDeepSeekBuildIntelligenceLlm({
    env: { DEEPSEEK_API_KEY: "test-key" },
    transport,
    ledgerDir,
    // Transport retries are bounded by provider configuration; no real waits here.
    sleep: () => Promise.resolve(),
  });
  return { llm, judgeCalls: () => judgeCalls, judgeMaxTokens };
}

describe("c9-live-6: a truncated judge reply under advisory enforcement", () => {
  it("the route is accepted on the deterministic gates and the judge report is inconclusive with the exact reason", async () => {
    const client = judgeFailureClient("truncated", join(dir, "ledger"));
    const { artifact, evidence } = await createStructuredContentPackageWithEvidence(
      { client_id: CLIENT, build_id: BUILD, page_content_contract: contractFor([FIRST_ROUTE]) },
      { llm: client.llm, resume: false, judgeEnforcement: "advisory" },
    );
    expect(artifact.payload.routes).toHaveLength(1);
    expect(evidence.repair_attempts).toBe(0);
    expect(client.judgeCalls()).toBe(1);
    const [report] = evidence.judge_reports ?? [];
    expect(validateJudgeReport(report).ok).toBe(true);
    expect(report?.verdict.overall).toBe("inconclusive");
    expect(report?.findings).toEqual([]);
    const reason = report?.not_assessed[0]?.reason ?? "";
    expect(reason).toContain("advisory enforcement does not stop the route");
    expect(reason).toContain("LLM_OUTPUT_TRUNCATED");
    expect(reason).toContain("(initial call)");
    expect(reason).toContain("finish_reason=length");
    expect(reason).toContain("output_tokens=2500");
    expect(reason).toContain("response length=");
  });

  it("blocking: the same truncated reply fails the request as today", async () => {
    const client = judgeFailureClient("truncated", join(dir, "ledger"));
    await expect(
      createStructuredContentPackageWithEvidence(
        { client_id: CLIENT, build_id: BUILD, page_content_contract: contractFor([FIRST_ROUTE]) },
        { llm: client.llm, resume: false, judgeEnforcement: "blocking" },
      ),
    ).rejects.toBeInstanceOf(LlmOutputTruncatedError);
  });
});

describe("other judge-call failures", () => {
  it("advisory: a transport failure after the bounded retries is inconclusive, not a failed route", async () => {
    const client = judgeFailureClient("transport", join(dir, "ledger"));
    const route = structuredClone(THIN_FACTS_REPLIES[0]) as Parameters<
      typeof validateRouteWithJudge
    >[0];
    const validation = await validateRouteWithJudge(route, FIRST_ROUTE, {
      clientId: CLIENT,
      buildId: BUILD,
      llm: client.llm,
      enforcement: "advisory",
    });
    expect(validation.verdict.contract_passed).toBe(true);
    expect(validation.judge.status).toBe("unusable");
    expect(validation.judge.status === "unusable" && validation.judge.reason).toContain(
      "DeepSeekTransportError",
    );
  });

  it("blocking: the same transport failure surfaces as today", async () => {
    const client = judgeFailureClient("transport", join(dir, "ledger"));
    const route = structuredClone(THIN_FACTS_REPLIES[0]) as Parameters<
      typeof validateRouteWithJudge
    >[0];
    await expect(
      validateRouteWithJudge(route, FIRST_ROUTE, {
        clientId: CLIENT,
        buildId: BUILD,
        llm: client.llm,
        enforcement: "blocking",
      }),
    ).rejects.toMatchObject({ name: "DeepSeekTransportError" });
  });

  it("advisory: a budget fault is not a judge failure and still stops the run", async () => {
    const route = structuredClone(THIN_FACTS_REPLIES[0]) as Parameters<
      typeof validateRouteWithJudge
    >[0];
    const llm = {
      executePolicyJson: () => Promise.reject(new BudgetExhaustedError("budget exhausted")),
    } as unknown as Parameters<typeof validateRouteWithJudge>[2]["llm"];
    await expect(
      validateRouteWithJudge(route, FIRST_ROUTE, {
        clientId: CLIENT,
        buildId: BUILD,
        llm,
        enforcement: "advisory",
      }),
    ).rejects.toBeInstanceOf(BudgetExhaustedError);
  });
});

describe("the judge's output cap and reply bound", () => {
  it("the CONTENT_VALIDATION profile cap is at least 6,000 tokens and is what the judge call sends", async () => {
    // Sizing: the live critique was still unfinished at 2,500 tokens (10,627
    // characters); the prompt bounds a full reply near 2,100 tokens.
    expect(DEFAULT_OUTPUT_TOKENS.CONTENT_VALIDATION).toBeGreaterThanOrEqual(6_000);
    const client = judgeFailureClient("truncated", join(dir, "ledger"));
    const route = structuredClone(THIN_FACTS_REPLIES[0]) as Parameters<
      typeof validateRouteWithJudge
    >[0];
    await validateRouteWithJudge(route, FIRST_ROUTE, {
      clientId: CLIENT,
      buildId: BUILD,
      llm: client.llm,
      enforcement: "advisory",
    });
    expect(client.judgeMaxTokens).toEqual([DEFAULT_OUTPUT_TOKENS.CONTENT_VALIDATION]);
  });

  it("the judge is told to send at most a bounded number of findings, most severe first", () => {
    expect(JUDGE_MAX_FINDINGS).toBe(8);
  });
});

describe("advisory: a judge configuration fault still fails loudly (audit of #199)", () => {
  it("a missing API key is a configuration error, not an inconclusive judge", async () => {
    const transport = vi.fn();
    const llm = createDeepSeekBuildIntelligenceLlm({
      env: {},
      transport,
      ledgerDir: join(dir, "ledger"),
    });
    const route = structuredClone(THIN_FACTS_REPLIES[0]) as Parameters<
      typeof validateRouteWithJudge
    >[0];
    await expect(
      validateRouteWithJudge(route, FIRST_ROUTE, {
        clientId: CLIENT,
        buildId: BUILD,
        llm,
        enforcement: "advisory",
      }),
    ).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
      message: expect.stringContaining("DEEPSEEK_API_KEY"),
    });
    expect(transport).not.toHaveBeenCalled();
  });
});
