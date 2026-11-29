/* L9_META
 * layer: test
 * role: llm_port_unit_test
 * status: active
 */

/**
 * `createDeepSeekChat` (ADR-0018): the LLM port's one DeepSeek transport is
 * the build path's own dispatch, retry, spend reservation and receipts, with
 * the model and output format taken from the call. Fake HTTP transport only.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDeepSeekChat,
  type DeepSeekChatCall,
  DeepSeekTransportError,
  TaskValidationError,
} from "../../src/build-intelligence/deepseek-llm.js";
import { LlmRunRecorder } from "../../src/services/llm-run-recorder.js";

let ledgerDir = "";
let bodies: Array<Record<string, unknown>> = [];

beforeEach(() => {
  ledgerDir = mkdtempSync(path.join(tmpdir(), "deepseek-chat-ledger-"));
  bodies = [];
});
afterEach(() => rmSync(ledgerDir, { recursive: true, force: true }));

function chat(replies: Array<{ status?: number; content?: string; finish?: string }>) {
  let index = 0;
  return createDeepSeekChat({
    env: { DEEPSEEK_API_KEY: "synthetic-deepseek-key", DEEPSEEK_BASE_URL: "https://ds.invalid" },
    ledgerDir,
    sleep: async () => undefined,
    clock: () => 0,
    transport: async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      const next = replies[Math.min(index, replies.length - 1)] ?? {};
      index += 1;
      if (next.status && next.status !== 200) return new Response("busy", { status: next.status });
      return new Response(
        JSON.stringify({
          choices: [
            { finish_reason: next.finish ?? "stop", message: { content: next.content ?? "ok" } },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
}

const call = (overrides: Partial<DeepSeekChatCall> = {}): DeepSeekChatCall => ({
  operation: "profile:serp-analysis",
  policyName: "profile:serp-analysis/thinking-disabled@1",
  model: "deepseek-flash",
  clientId: "client-1",
  module: "serp-intelligence",
  purpose: "unit",
  systemPrompt: "system",
  userPrompt: "user",
  maxOutputTokens: 100,
  thinking: "disabled",
  temperature: 0.2,
  attempt: "initial",
  ...overrides,
});

describe("createDeepSeekChat", () => {
  it("sends the call's model and a text request with thinking stated, and records one receipt", async () => {
    const recorder = new LlmRunRecorder("seo-run:chat");
    const result = await chat([{ content: "hello" }])(call({ recorder }));
    expect(result).toMatchObject({ content: "hello", promptTokens: 50, completionTokens: 10 });
    expect(result.costUsd).toBeGreaterThan(0);
    expect(bodies[0]).toMatchObject({
      model: "deepseek-flash",
      max_tokens: 100,
      thinking: { type: "disabled" },
      temperature: 0.2,
    });
    expect(bodies[0]?.response_format).toBeUndefined();
    const receipts = recorder.providerAttemptReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      operation: "profile:serp-analysis",
      model: "deepseek-flash",
      outcome: "OK",
      dispatched: true,
    });
    recorder.close();
  });

  it("asks for a JSON object only when the call does", async () => {
    await chat([{ content: "{}" }])(call({ responseFormat: "json_object" }));
    expect(bodies[0]?.response_format).toEqual({ type: "json_object" });
  });

  it("retries a transient provider fault on the same prompt, recording each dispatch", async () => {
    const recorder = new LlmRunRecorder("seo-run:chat-retry");
    await chat([{ status: 503 }, { content: "ok" }])(call({ recorder }));
    expect(bodies).toHaveLength(2);
    expect(recorder.providerAttemptReceipts().map((r) => r.outcome)).toEqual([
      "TRANSPORT_ERROR",
      "OK",
    ]);
    recorder.close();
  });

  it("returns a cut reply marked incomplete, text or JSON, with its billed receipt", async () => {
    const recorder = new LlmRunRecorder("seo-run:chat-cut");
    const text = await chat([{ content: "partial", finish: "length" }])(call({ recorder }));
    expect(text).toMatchObject({ content: "partial", finishReason: "length", incomplete: true });
    expect(recorder.lastProviderAttempt()?.outcome).toBe("OUTPUT_TRUNCATED");
    const json = await chat([{ content: '{"a":', finish: "length" }])(
      call({ responseFormat: "json_object", recorder }),
    );
    expect(json).toMatchObject({ incomplete: true, completionTokens: 10 });
    expect(json.costUsd).toBeGreaterThan(0);
    recorder.close();
  });

  it("does not retry a dispatch the caller aborted", async () => {
    const controller = new AbortController();
    let dispatches = 0;
    const aborting = createDeepSeekChat({
      env: { DEEPSEEK_API_KEY: "synthetic-deepseek-key", DEEPSEEK_BASE_URL: "https://ds.invalid" },
      ledgerDir,
      sleep: async () => undefined,
      transport: async (_url, init) => {
        dispatches += 1;
        controller.abort();
        expect(init.signal?.aborted).toBe(true);
        throw new DOMException("aborted", "AbortError");
      },
    });
    await expect(aborting(call({ signal: controller.signal }))).rejects.toBeInstanceOf(
      DeepSeekTransportError,
    );
    expect(dispatches).toBe(1);
  });

  it("refuses an unpriced model before any dispatch", async () => {
    await expect(chat([{}])(call({ model: "deepseek-unpriced" }))).rejects.toBeInstanceOf(
      TaskValidationError,
    );
    expect(bodies).toHaveLength(0);
  });
});
