/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({ default: { post } }));
const config = vi.hoisted(() => ({ PERPLEXITY_API_KEY: "pk-test" as string | undefined }));
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => config,
}));

import {
  AnswerEngineNotConfiguredError,
  AnswerEngineUnobservedError,
  getAnswerEnginePort,
  PerplexityAnswerEnginePort,
  readPerplexityReply,
} from "../../src/modules/aeo-geo/answer-engine-port.js";
import { LlmRunRecorder } from "../../src/services/llm-run-recorder.js";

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
  post.mockReset();
  config.PERPLEXITY_API_KEY = "pk-test";
});

/** Campaign 8 Q4 / ADR-0018: the engine is optional; with no key nothing is sent. */
describe("AnswerEngineObservationPort without its key", () => {
  it("reports not configured and refuses with a typed error before any request", async () => {
    config.PERPLEXITY_API_KEY = undefined;
    const port = getAnswerEnginePort("perplexity");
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
    expect(getAnswerEnginePort("perplexity").isConfigured()).toBe(false);
  });
});

describe("AnswerEngineObservationPort (Perplexity)", () => {
  it("confines the direct provider call and returns the answer with what it cites", async () => {
    post.mockResolvedValue({ data: agentReply("Beta does [2]. So does Alpha [1][2].") });
    const port = getAnswerEnginePort("perplexity");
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
      { effort: "fast", input: "who does metal roofing?" },
      expect.objectContaining({ headers: { Authorization: "Bearer pk-test" } }),
    );
  });

  it("passes a refused or failed request on as an error, never as an empty observation", async () => {
    post.mockRejectedValue(new Error("Request failed with status code 401"));
    await expect(getAnswerEnginePort("perplexity").observe("q")).rejects.toThrow(/401/);
  });

  it("returns a singleton port instance", () => {
    expect(getAnswerEnginePort("perplexity")).toBe(getAnswerEnginePort("perplexity"));
    expect(getAnswerEnginePort("perplexity")).toBeInstanceOf(PerplexityAnswerEnginePort);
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
    await getAnswerEnginePort("perplexity").observe("q1");
    await getAnswerEnginePort("perplexity").observe("q2");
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
    await getAnswerEnginePort("perplexity").observe("q");
    recorder.close();
    expect(bypassesWhenRequestIssued).toBe(1);
  });
});
