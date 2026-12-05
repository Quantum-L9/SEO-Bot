/* L9_META
 * layer: test
 * role: api_route_test
 * status: active
 */

/**
 * The structured-content endpoint returns the producer's report beside the
 * sealed artifact, and in its typed 422 bodies (ADR-0019; campaign 8 lane
 * SB-2b, item 7). Additive only: the artifact's own fields and the existing
 * error fields are unchanged. The REAL producer and DeepSeek client run on a
 * fake transport over the recorded thin-facts reply set; no network call.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertIntelligenceArtifactIntegrity,
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
  validateJudgeReport,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildIntelligenceLlm } from "../../src/build-intelligence/deepseek-llm.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// The judge enforcement is read through the config gateway (getConfig()).
const judgeConfig = vi.hoisted(() => ({ enforcement: "advisory" as "advisory" | "blocking" }));

vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    OPERATOR_API_KEY: "op-key",
    SEO_BOT_API_KEY: "machine-key",
    TRUST_PROXY: false,
    DASHBOARD_ALLOWED_ORIGINS: undefined,
    SEO_BOT_JUDGE_ENFORCEMENT: judgeConfig.enforcement,
  }),
}));

const holder = vi.hoisted(() => ({ llm: null as unknown }));

vi.mock("../../src/build-intelligence/deepseek-llm.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../src/build-intelligence/deepseek-llm.js")>();
  return {
    ...original,
    getDeepSeekBuildIntelligenceLlm: () => {
      if (!holder.llm) throw new Error("test: no fake DeepSeek client installed");
      return holder.llm as BuildIntelligenceLlm;
    },
  };
});

import { registerBuildIntelligenceRoutes } from "../../src/api/build-intelligence.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";
import { resetJudgeEnforcementForTests } from "../../src/build-intelligence/judge-enforcement.js";
import {
  _resetRunEvidenceStore,
  _setRunEvidenceStateRootForTests,
} from "../../src/build-intelligence/run-evidence-store.js";
import { _setStructuredContentResumeRootForTests } from "../../src/build-intelligence/structured-content-resume.js";
import { fakeDeepSeekLlm } from "../build-intelligence/fixtures/fake-deepseek.js";
import {
  THIN_FACTS_CONTRACT,
  THIN_FACTS_REPLIES,
} from "../build-intelligence/fixtures/thin-facts-plumbing.js";

const AUTH = { authorization: "Bearer machine-key" };
const CLIENT = "harbor-lane";
const GENERATION_SYSTEM = "You are the sole owner of final website prose";

let app: FastifyInstance;
let dir: string;
let buildSeq = 0;

function contractFor(
  buildId: string,
  routes: PageContentContractRoute[],
): PageContentContractArtifact {
  const ref = {
    artifact_type: "website_build_blueprint" as const,
    artifact_id: "x",
    payload_digest: "y",
  };
  return sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: CLIENT,
    build_id: buildId,
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload: {
      schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
      compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
      inputs: {
        website_build_blueprint: ref,
        seo_content_blueprint: { ...ref, artifact_type: "seo_content_blueprint" },
        business_facts_digest: "abc",
      },
      routes,
    } as PageContentContractV1,
  });
}

/** A span from route 1's first paragraph, so the objection is evidenced there. */
function objection() {
  const reply = THIN_FACTS_REPLIES[0] as StructuredContentRoute;
  for (const section of reply.sections) {
    for (const block of section.blocks) {
      if (block.kind !== "paragraph") continue;
      return {
        seo_blueprint_passed: false,
        contract_passed: false,
        findings: [
          {
            criterion: "search_intent",
            section_id: section.section_id,
            quoted_span: block.text.split(" ").slice(0, 5).join(" "),
            observed: "the opening names the business before the service searched for",
            reason: "the primary query is a service query",
            severity: "major",
            confidence: 0.7,
            suggested_direction: "content",
          },
        ],
      };
    }
  }
  throw new Error("fixture has no paragraph");
}

/** Route 1's longest paragraph, reworded by one word: a cross-route near-duplicate. */
function nearCopyOfRouteOne(): string {
  const first = THIN_FACTS_REPLIES[0] as StructuredContentRoute;
  const paragraphs = first.sections
    .flatMap((section) => section.blocks)
    .flatMap((block) => (block.kind === "paragraph" ? [block.text] : []))
    .sort((left, right) => right.length - left.length);
  const words = (paragraphs[0] as string).split(" ");
  words[words.length - 1] = "today.";
  return words.join(" ");
}

function installModel(
  judge: () => unknown,
  options: { nearCopyOnRouteTwo?: boolean } = {},
): { judgeCalls: () => number } {
  let judgeCalls = 0;
  const { llm } = fakeDeepSeekLlm(
    ({ system, user }) => {
      if (system.startsWith(GENERATION_SYSTEM)) {
        const routeId = (
          JSON.parse(user.split("\n\n---\n")[0] as string) as {
            contract_route: { route_id: string };
          }
        ).contract_route.route_id;
        const index = THIN_FACTS_CONTRACT.findIndex((route) => route.route_id === routeId);
        const reply = structuredClone(THIN_FACTS_REPLIES[index]) as StructuredContentRoute;
        if (options.nearCopyOnRouteTwo && index === 1) {
          reply.sections
            .find((section) => section.blocks.some((block) => block.kind === "paragraph"))
            ?.blocks.push({ kind: "paragraph", text: nearCopyOfRouteOne() });
        }
        return reply;
      }
      judgeCalls += 1;
      return judge();
    },
    join(dir, "ledger"),
  );
  holder.llm = llm;
  return { judgeCalls: () => judgeCalls };
}

async function post(routes: PageContentContractRoute[]) {
  buildSeq += 1;
  const buildId = `build-sb2b-api-${buildSeq}`;
  const response = await app.inject({
    method: "POST",
    url: "/api/build-intelligence/structured-content",
    headers: AUTH,
    payload: {
      client_id: CLIENT,
      build_id: buildId,
      page_content_contract: contractFor(buildId, routes),
    },
  });
  return { response, body: response.json() as Record<string, unknown> };
}

interface DeliveredReport {
  schema: string;
  judge_enforcement: string;
  judge_reports: Array<{
    verdict: { overall: string };
    disposition: { returned_to_caller: boolean };
  }>;
  content_warnings: Array<{ route_id: string; warning: string }>;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sb2b-api-"));
  _setRunEvidenceStateRootForTests(join(dir, "state"));
  _setStructuredContentResumeRootForTests(join(dir, "resume"));
  _resetRateLimiter();
  _resetRunEvidenceStore();
  resetJudgeEnforcementForTests();
  app = Fastify({ logger: false });
  registerApiSecurity(app);
  await registerBuildIntelligenceRoutes(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  holder.llm = null;
  judgeConfig.enforcement = "advisory";
  resetJudgeEnforcementForTests();
  _setStructuredContentResumeRootForTests(undefined);
  _setRunEvidenceStateRootForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe("structured-content response carries the judge reports and warnings (additive)", () => {
  it("seals a five-route thin-facts package in advisory mode with an objection, returning the reports beside an unchanged artifact", async () => {
    installModel(objection);
    const { response, body } = await post(THIN_FACTS_CONTRACT);
    expect(response.statusCode).toBe(201);

    // The artifact is the sealed artifact: every existing field is there and
    // its integrity still verifies with the extra sibling field present.
    const { structured_content_report: report, ...artifact } = body as {
      structured_content_report: DeliveredReport;
    } & Record<string, unknown>;
    expect(() => assertIntelligenceArtifactIntegrity(artifact as never)).not.toThrow();
    expect(artifact).toMatchObject({ artifact_type: "structured_content_package" });

    expect(report.schema).toBe("l9.seo-bot-structured-content-report/v1");
    expect(report.judge_enforcement).toBe("advisory");
    expect(report.judge_reports).toHaveLength(5);
    expect(report.judge_reports[0]?.verdict.overall).toBe("fail");
    for (const judgeReport of report.judge_reports) {
      expect(validateJudgeReport(judgeReport).ok).toBe(true);
      expect(judgeReport.disposition.returned_to_caller).toBe(true);
    }
    expect(Array.isArray(report.content_warnings)).toBe(true);
  });

  it("a reworded near-copy of route 1 on route 2 now fails typed, with the report (campaign 10, F-009)", async () => {
    // Was a warning under #164; campaign 10 makes a reworded cross-route
    // repeat of main content a finding. The deterministic gate fails it in
    // advisory mode too, and the typed 422 still carries what was judged.
    installModel(objection, { nearCopyOnRouteTwo: true });
    const { response, body } = await post(THIN_FACTS_CONTRACT);
    expect(response.statusCode).toBe(422);
    expect(body).toMatchObject({
      error: "CONTENT_REQUIREMENT_UNSATISFIED",
      failed_requirements: expect.arrayContaining([
        expect.stringMatching(/^DUPLICATE_CONTENT: .* repeats route "/),
      ]),
    });
    expect(
      (body as { structured_content_report?: unknown }).structured_content_report,
    ).toMatchObject({ schema: "l9.seo-bot-structured-content-report/v1" });
  });

  it("a typed 422 keeps its existing fields and adds the report, in blocking mode", async () => {
    judgeConfig.enforcement = "blocking";
    resetJudgeEnforcementForTests();
    installModel(objection);
    const { response, body } = await post([THIN_FACTS_CONTRACT[0] as PageContentContractRoute]);
    expect(response.statusCode).toBe(422);
    expect(body).toMatchObject({
      error: "CONTENT_REQUIREMENT_UNSATISFIED",
      failed_requirements: [expect.stringContaining("semantic judge (major) search_intent")],
      unsupported_claims: [],
      run_id: expect.any(String),
    });
    const report = body.structured_content_report as DeliveredReport;
    expect(report.judge_enforcement).toBe("blocking");
    expect(report.judge_reports.length).toBeGreaterThanOrEqual(1);
    expect(report.judge_reports[0]?.verdict.overall).toBe("fail");
    expect(report.judge_reports.every((entry) => entry.disposition.returned_to_caller)).toBe(true);
  });
});

describe("accepted routes keep their section roles (review fix on #184)", () => {
  it("an exact repeat in the CTA sections of two routes is a warning, not a repair", async () => {
    const line = "Call Harbor Lane Plumbing to book a visit this week.";
    let generations = 0;
    const { llm } = fakeDeepSeekLlm(
      ({ system, user }) => {
        if (!system.startsWith(GENERATION_SYSTEM)) {
          return { seo_blueprint_passed: true, contract_passed: true };
        }
        generations += 1;
        const routeId = (
          JSON.parse(user.split("\n\n---\n")[0] as string) as {
            contract_route: { route_id: string };
          }
        ).contract_route.route_id;
        const index = THIN_FACTS_CONTRACT.findIndex((route) => route.route_id === routeId);
        const reply = structuredClone(THIN_FACTS_REPLIES[index]) as StructuredContentRoute;
        reply.sections
          .find((section) => section.section_id === "cta")
          ?.blocks.push({ kind: "paragraph", text: line });
        return reply;
      },
      join(dir, "ledger"),
    );
    holder.llm = llm;
    const { response, body } = await post(THIN_FACTS_CONTRACT.slice(0, 2));
    expect(response.statusCode).toBe(201);
    expect(generations).toBe(2);
    const report = body.structured_content_report as DeliveredReport;
    expect(report.content_warnings).toContainEqual({
      route_id: THIN_FACTS_CONTRACT[1]?.route_id,
      warning: expect.stringMatching(/^DUPLICATE_CONTENT: sections\.cta\./),
    });
  });
});

describe("the duplication check runs before the judge", () => {
  it("a draft that already fails duplication is not judged", async () => {
    // Route 2 repeats route 1's first prose paragraph exactly: a deterministic
    // finding. Its draft must not be sent to the judge.
    const routes = THIN_FACTS_CONTRACT.slice(0, 2);
    const first = THIN_FACTS_REPLIES[0] as StructuredContentRoute;
    const copied = first.sections
      .flatMap((section) => section.blocks)
      .find((block) => block.kind === "paragraph" && block.text.split(" ").length >= 8);
    let judgeCalls = 0;
    const { llm } = fakeDeepSeekLlm(
      ({ system, user }) => {
        if (!system.startsWith(GENERATION_SYSTEM)) {
          judgeCalls += 1;
          return { seo_blueprint_passed: true, contract_passed: true };
        }
        const routeId = (
          JSON.parse(user.split("\n\n---\n")[0] as string) as {
            contract_route: { route_id: string };
          }
        ).contract_route.route_id;
        const index = THIN_FACTS_CONTRACT.findIndex((route) => route.route_id === routeId);
        const reply = structuredClone(THIN_FACTS_REPLIES[index]) as StructuredContentRoute;
        if (index === 1 && copied && !user.includes("repair_instructions")) {
          const prose = reply.sections.find((section) =>
            section.blocks.some((block) => block.kind === "paragraph"),
          );
          prose?.blocks.push(structuredClone(copied));
        }
        return reply;
      },
      join(dir, "ledger"),
    );
    holder.llm = llm;
    const { response, body } = await post(routes);
    expect(response.statusCode).toBe(201);
    const report = body.structured_content_report as DeliveredReport & {
      judge_reports: Array<{ subject: { route: string }; verdict: { overall: string } }>;
    };
    // Route 1 judged once; route 2's copied draft not judged, its repair judged.
    expect(report.judge_reports.map((entry) => entry.verdict.overall)).toEqual([
      "pass",
      "not_run",
      "pass",
    ]);
    expect(judgeCalls).toBe(2);
  });
});
