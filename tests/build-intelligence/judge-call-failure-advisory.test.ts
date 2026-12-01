/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 9 lane LIVE-F-6 (CTO directive): live run c9-live-6 stopped on
 * /how-it-works with
 *
 *   502 LLM_OUTPUT_TRUNCATED at CONTENT_VALIDATION/initial: content-validation:
 *   /how-it-works:c9-live-6 (initial call) stopped at its 2500-token output cap
 *   (finish_reason=length, output_tokens=2500, response length=10627)
 *
 * CONTENT_VALIDATION is the semantic judge. Under advisory enforcement a judge
 * call that is truncated, fails its transport after the bounded retries, or
 * returns an unusable reply never fails the route: the route proceeds on the
 * deterministic gates and the judge report is inconclusive with the exact
 * reason. Blocking enforcement is unchanged. Every run goes through the real
 * DeepSeek client on a fake transport; generation replies are the recorded
 * thin-facts set.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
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
import { createStructuredContentPackageWithEvidence } from "../../src/build-intelligence/structured-content.js";
import { LlmOutputTruncatedError } from "../../src/services/llm-parse.js";
import { completionResponse } from "./fixtures/fake-deepseek.js";
import { THIN_FACTS_CONTRACT, THIN_FACTS_REPLIES } from "./fixtures/thin-facts-plumbing.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const CLIENT = "qap";
const BUILD = "c9-live-6";
const GENERATION_SYSTEM = "You are the sole owner of final website prose";
const ROUTE = THIN_FACTS_CONTRACT[0] as PageContentContractRoute;

function contractFor(routes: PageContentContractRoute[]): PageContentContractArtifact {
  const ref = {
    artifact_type: "website_build_blueprint" as const,
    artifact_id: "x",
    payload_digest: "y",
  };
  const payload = {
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
function fakeClient(judge: JudgeAnswer, ledgerDir: string) {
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

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "live-f-6-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("c9-live-6: a truncated judge reply under advisory enforcement", () => {
  it("the route is accepted on the deterministic gates and the judge report is inconclusive with the exact reason", async () => {
    const client = fakeClient("truncated", join(dir, "ledger"));
    const { artifact, evidence } = await createStructuredContentPackageWithEvidence(
      { client_id: CLIENT, build_id: BUILD, page_content_contract: contractFor([ROUTE]) },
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
    const client = fakeClient("truncated", join(dir, "ledger"));
    await expect(
      createStructuredContentPackageWithEvidence(
        { client_id: CLIENT, build_id: BUILD, page_content_contract: contractFor([ROUTE]) },
        { llm: client.llm, resume: false, judgeEnforcement: "blocking" },
      ),
    ).rejects.toBeInstanceOf(LlmOutputTruncatedError);
  });
});

describe("other judge-call failures", () => {
  it("advisory: a transport failure after the bounded retries is inconclusive, not a failed route", async () => {
    const client = fakeClient("transport", join(dir, "ledger"));
    const route = structuredClone(THIN_FACTS_REPLIES[0]) as Parameters<
      typeof validateRouteWithJudge
    >[0];
    const validation = await validateRouteWithJudge(route, ROUTE, {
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
    const client = fakeClient("transport", join(dir, "ledger"));
    const route = structuredClone(THIN_FACTS_REPLIES[0]) as Parameters<
      typeof validateRouteWithJudge
    >[0];
    await expect(
      validateRouteWithJudge(route, ROUTE, {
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
      validateRouteWithJudge(route, ROUTE, {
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
    const client = fakeClient("truncated", join(dir, "ledger"));
    const route = structuredClone(THIN_FACTS_REPLIES[0]) as Parameters<
      typeof validateRouteWithJudge
    >[0];
    await validateRouteWithJudge(route, ROUTE, {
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
