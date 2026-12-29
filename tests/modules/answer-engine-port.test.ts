/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({
  default: { post, isAxiosError: (e: unknown) => typeof e === "object" && !!e && "response" in e },
}));
const config = vi.hoisted(() => ({ PERPLEXITY_API_KEY: "pk-test" as string | undefined }));
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => config,
}));

import { BudgetExhaustedError } from "../../src/build-intelligence/deepseek-llm.js";
import { providerSpendGate } from "../../src/build-intelligence/provider-spend.js";
import { buildSpendSummary } from "../../src/build-intelligence/spend-ledger.js";
import {
  AnswerEngineNotConfiguredError,
  AnswerEngineUnobservedError,
  getAnswerEnginePort,
  PerplexityAnswerEnginePort,
  readPerplexityReply,
} from "../../src/modules/aeo-geo/answer-engine-port.js";
import { LlmRunRecorder } from "../../src/services/llm-run-recorder.js";

const dir = mkdtempSync(path.join(tmpdir(), "perplexity-spend-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let run = 0;
/** The real ledger, one client per test. */
const gate = (dailyUsd = 1) =>
  providerSpendGate("perplexity", {
    clientId: `client-${run}`,
    buildId: "b",
    dir,
    ceilings: { monthlyUsd: 20, weeklyUsd: 7, globalMonthlyUsd: 31, dailyUsd },
    siteIds: async () => [],
  });
const perplexity = (dailyUsd?: number) => getAnswerEnginePort("perplexity", gate(dailyUsd));
const spent = () => buildSpendSummary({ dir, clientId: `client-${run}`, buildId: "b" });

/** A reply in the shape Perplexity's Agent API documents. */
function agentReply(
  text: string,
  urls: string[] = ["https://alpha.example/", "https://beta.example/"],
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "resp_1",
    object: "response",
    model: "engine-model",
    status: "completed",
    error: null,
    output: [
      {
        type: "search_results",
        queries: ["q"],
        results: urls.map((url, at) => ({ id: at + 1, url, title: "t", snippet: "s" })),
      },
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    usage: { total_tokens: 10, cost: { currency: "USD", total_cost: 0.0041 } },
    ...over,
  };
}

beforeEach(() => {
  run += 1;
  post.mockReset();
  config.PERPLEXITY_API_KEY = "pk-test";
});

/** Campaign 8 Q4 / ADR-0018: the engine is optional; with no key nothing is sent. */
describe("AnswerEngineObservationPort without its key", () => {
  it("reports not configured and refuses with a typed error before any request", async () => {
    config.PERPLEXITY_API_KEY = undefined;
    const port = perplexity();
    expect(port.isConfigured()).toBe(false);
    const error = await port.observe("q").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AnswerEngineNotConfiguredError);
    expect(error).toMatchObject({
      code: "ANSWER_ENGINE_NOT_CONFIGURED",
      key: "PERPLEXITY_API_KEY",
    });
    expect(post).not.toHaveBeenCalled();
  });

  it("treats a blank key as absent", () => {
    config.PERPLEXITY_API_KEY = "  ";
    expect(perplexity().isConfigured()).toBe(false);
  });
});

describe("AnswerEngineObservationPort (Perplexity)", () => {
  it("confines the direct provider call and returns the answer with what it cites", async () => {
    post.mockResolvedValue({ data: agentReply("Beta does [2]. So does Alpha [1][2].") });
    const port = perplexity();
    expect(port.engine).toBe("perplexity");
    expect(await port.observe("who does metal roofing?")).toEqual({
      content: "Beta does [2]. So does Alpha [1][2].",
      citations: ["https://beta.example/", "https://alpha.example/"],
      retrieved: ["https://alpha.example/", "https://beta.example/"],
      model: "engine-model",
      costUsd: 0.0041,
    });
    // The provider host is only ever reached from inside this port.
    expect(post).toHaveBeenCalledWith(
      "https://api.perplexity.ai/v1/agent",
      { effort: "fast", max_output_tokens: 4096, input: "who does metal roofing?" },
      expect.objectContaining({ headers: { Authorization: "Bearer pk-test" } }),
    );
  });

  it("passes a refused or failed request on as an error, never as an empty observation", async () => {
    post.mockRejectedValue(new Error("Request failed with status code 401"));
    await expect(perplexity().observe("q")).rejects.toThrow(/401/);
  });

  it("is the port of the engine asked for", () => {
    expect(getAnswerEnginePort("perplexity", gate())).toBeInstanceOf(PerplexityAnswerEnginePort);
  });
});

/** The founder's limit of 1 USD a day per site holds for this provider too. */
describe("AnswerEngineObservationPort: every call is on the spend ledger", () => {
  it("reserves a call before it leaves, and then counts what the reply says it cost", async () => {
    let reserved = -1;
    post.mockImplementation(async () => {
      reserved = spent().counted_usd;
      return { data: agentReply("a [1]") };
    });
    await perplexity().observe("q");
    expect(reserved).toBe(0.05);
    expect(spent()).toMatchObject({ calls: 1, counted_usd: 0.0041 });
    expect(spent().by_provider).toHaveProperty("perplexity");
  });

  it("sends nothing once the day's limit would be passed", async () => {
    post.mockResolvedValue({
      data: agentReply("a [1]", undefined, { usage: { cost: { total_cost: 0.03 } } }),
    });
    const port = perplexity(0.1);
    await port.observe("q1"); // 0.03 spent
    await port.observe("q2"); // 0.06 spent, and 0.05 more would be 0.11
    await expect(port.observe("q3")).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("sends nothing while paid calls are off", async () => {
    await expect(perplexity(0).observe("q")).rejects.toThrow(/DAILY_SPEND_CAP=0/);
    expect(post).not.toHaveBeenCalled();
  });

  it("counts an answer that cannot be read: it was paid for", async () => {
    post.mockResolvedValue({ data: agentReply("no marker") });
    await expect(perplexity().observe("q")).rejects.toThrow(AnswerEngineUnobservedError);
    expect(spent().counted_usd).toBe(0.0041);
  });

  it.each([
    ["a request refused with 401", { response: { status: 401 } }, 0],
    ["a server error", { response: { status: 503 } }, 0.05],
    ["a timeout", { response: undefined }, 0.05],
    ["a reply that names no cost", undefined, 0.05],
  ])("counts %s at what it can have cost", async (_name, failure, counted) => {
    if (failure) post.mockRejectedValue(failure);
    else post.mockResolvedValue({ data: agentReply("a [1]", undefined, { usage: null }) });
    await perplexity()
      .observe("q")
      .catch(() => undefined);
    expect(spent()).toMatchObject({ calls: 1, counted_usd: counted });
  });
});

describe("reading an Agent API reply", () => {
  it("does not call a source cited when it was only retrieved", () => {
    expect(readPerplexityReply(agentReply("Only Alpha [1].")).citations).toEqual([
      "https://alpha.example/",
    ]);
  });

  it.each([
    ["[web:1]", ["https://alpha.example/"]],
    ["[1, 2]", ["https://alpha.example/", "https://beta.example/"]],
    ["[2], and an unknown [9]", ["https://beta.example/"]],
  ])("reads the marker form %s", (marker, cited) => {
    expect(readPerplexityReply(agentReply(`Answer ${marker}.`)).citations).toEqual(cited);
  });

  it.each([
    ["an empty body", ""],
    ["no body", null],
    ["the retired chat shape", { choices: [{ message: { content: "a" } }], citations: [] }],
    ["a failed run", agentReply("Alpha [1].", undefined, { status: "failed" })],
    ["an unfinished run", agentReply("Alpha [1].", undefined, { status: "incomplete" })],
    ["an error", agentReply("Alpha [1].", undefined, { error: { type: "invalid_request" } })],
    ["no output", agentReply("Alpha [1].", undefined, { output: null })],
    ["no answer", agentReply("  ")],
    ["no sources", agentReply("Alpha [1].", [])],
    ["an answer that marks no source", agentReply("Alpha does roofing.")],
    ["markers that match no source", agentReply("Alpha [7].")],
  ])("reports %s as unobserved, never as not cited", (_name, body) => {
    expect(() => readPerplexityReply(body)).toThrow(AnswerEngineUnobservedError);
  });

  it("does not guess when one source number names two pages", () => {
    const reply = agentReply("Alpha [1].");
    (reply.output as unknown[]).push({
      type: "search_results",
      results: [{ id: 1, url: "https://other.example/" }],
    });
    expect(() => readPerplexityReply(reply)).toThrow(/source 1 names more than one page/);
  });
});

/**
 * `direct_provider_bypass_count` is the number of bypasses that HAPPENED. This
 * port is SEO-Bot's only sanctioned site where a provider is reached outside
 * @quantum-l9/llm-router, so a run's count is non-zero exactly when this port
 * ran during it — and zero because it did not, never because zero is expected.
 */
describe("AnswerEngineObservationPort — direct provider bypass is recorded", () => {
  it("publishes one bypass event per observation to the open run", async () => {
    post.mockResolvedValue({ data: agentReply("a [1]") });
    const recorder = new LlmRunRecorder("seo-run:test");
    await perplexity().observe("q1");
    await perplexity().observe("q2");
    recorder.close();

    const bypasses = recorder.snapshot().direct_provider_bypasses;
    expect(bypasses).toHaveLength(2);
    expect(bypasses[0]).toMatchObject({
      site: "aeo-geo:answer-engine-observation",
      engine: "perplexity",
    });
    expect(bypasses[0]!.rationale).toBeTruthy();
  });

  it("records nothing for a run during which the port never ran", async () => {
    const recorder = new LlmRunRecorder("seo-run:quiet");
    recorder.close();
    expect(recorder.snapshot().direct_provider_bypasses).toEqual([]);
  });

  it("records the bypass BEFORE the provider request leaves, not on success", async () => {
    // The bypass is the event, not its outcome. Recording it ahead of the
    // request means a provider call that later fails is still counted as the
    // bypass it was.
    const recorder = new LlmRunRecorder("seo-run:test");
    let bypassesWhenRequestIssued = -1;
    post.mockImplementation(async () => {
      bypassesWhenRequestIssued = recorder.snapshot().direct_provider_bypasses.length;
      return { data: agentReply("a [1]") };
    });
    await perplexity().observe("q");
    recorder.close();
    expect(bypassesWhenRequestIssued).toBe(1);
  });
});
