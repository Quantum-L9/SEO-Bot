/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 8 SB-1 (RC1, RC4): bounded transport recovery, pinned temperatures,
 * typed ledger failures, attempt durations, and configured model pricing in
 * the direct DeepSeek client. Recorded or fake transports only; no live call.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BuildIntelligenceOperation,
  createDeepSeekBuildIntelligenceLlm,
  DEEPSEEK_PROVIDER_POLICIES,
  DeepSeekBlankReplyError,
  DeepSeekOutputTruncatedError,
  DeepSeekTransportError,
  SpendLedgerIoError,
  TaskValidationError,
  transportBackoffMs,
} from "../../src/build-intelligence/deepseek-llm.js";
import {
  DEEPSEEK_PROVIDER_CONFIG_PATH_ENV,
  DEFAULT_DEEPSEEK_PROVIDER_CONFIG,
  DeepSeekProviderConfigError,
  loadDeepSeekProviderConfig,
  validateDeepSeekProviderConfig,
} from "../../src/build-intelligence/deepseek-provider-config.js";
import { LlmRunRecorder } from "../../src/services/llm-run-recorder.js";

const USAGE = { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_100 };

function reply(content: string, finishReason = "stop"): Response {
  return new Response(
    JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
      usage: USAGE,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deepseek-recovery-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function harness(
  transport: (url: string, init: RequestInit) => Promise<Response>,
  extra: Partial<NonNullable<Parameters<typeof createDeepSeekBuildIntelligenceLlm>[0]>> = {},
) {
  const waits: number[] = [];
  let tick = 0;
  const llm = createDeepSeekBuildIntelligenceLlm({
    env: { DEEPSEEK_API_KEY: "test-key" },
    transport,
    ledgerDir: dir,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    // Each clock read advances 25 ms, so a dispatch measures a known duration.
    clock: () => {
      tick += 25;
      return tick;
    },
    ...extra,
  });
  return { llm, waits };
}

function call(
  llm: ReturnType<typeof createDeepSeekBuildIntelligenceLlm>,
  recorder: LlmRunRecorder,
  operation: BuildIntelligenceOperation = "STRUCTURED_CONTENT_GENERATION",
  counter?: { value: number },
) {
  return llm.executePolicyJson(operation, {
    clientId: "client",
    buildId: "build",
    module: "test",
    purpose: "structured-content:route-3",
    systemPrompt: "json",
    userPrompt: "route",
    validate: (value) => value as { ok: boolean },
    schemaRepairAttempts: 1,
    recorder,
    callCounter: counter,
  });
}

describe("DeepSeek transport recovery", () => {
  it("retries a 503 and a blank JSON reply, then returns the reply without spending the repair", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(new Response("overloaded", { status: 503 }))
      .mockResolvedValueOnce(reply("   \n ", "stop"))
      .mockResolvedValueOnce(reply('{"ok":true}'));
    const recorder = new LlmRunRecorder("recovery");
    const counter = { value: 0 };
    const { llm, waits } = harness(transport);

    await expect(call(llm, recorder, "STRUCTURED_CONTENT_GENERATION", counter)).resolves.toEqual({
      ok: true,
    });

    expect(transport).toHaveBeenCalledTimes(3);
    // The logical call is counted once, on the usable reply.
    expect(counter.value).toBe(1);
    expect(waits).toEqual([1_000, 2_000]);
    const receipts = recorder.providerAttemptReceipts();
    expect(receipts.map((receipt) => [receipt.transport_retry, receipt.outcome])).toEqual([
      [0, "TRANSPORT_ERROR"],
      [1, "BLANK_REPLY"],
      [2, "OK"],
    ]);
    expect(receipts.every((receipt) => receipt.attempt === "initial")).toBe(true);
    expect(receipts.every((receipt) => receipt.duration_ms === 25)).toBe(true);
    // The 503 has no known charge; the blank reply was billed and is priced.
    expect(receipts[0]?.cost_usd).toBeNull();
    expect(receipts[1]?.cost_usd).toBeCloseTo((1_000 * 1.32 + 100 * 3.96) / 1_000_000, 12);
    // One attributed decision for one logical call.
    expect(recorder.operationsFor("STRUCTURED_CONTENT_GENERATION")).toHaveLength(1);
  });

  it("surfaces a typed blank-reply error once the bounded retries are spent", async () => {
    const transport = vi.fn().mockImplementation(() => Promise.resolve(reply("", "stop")));
    const recorder = new LlmRunRecorder("blank");
    const { llm } = harness(transport);
    const failure = await call(llm, recorder).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DeepSeekBlankReplyError);
    expect(failure).toBeInstanceOf(DeepSeekTransportError);
    expect((failure as DeepSeekBlankReplyError).code).toBe("DEEPSEEK_BLANK_REPLY");
    expect(transport).toHaveBeenCalledTimes(
      1 + DEFAULT_DEEPSEEK_PROVIDER_CONFIG.transport_retry.max_retries,
    );
    const receipts = recorder.providerAttemptReceipts();
    expect(receipts.every((receipt) => receipt.outcome === "BLANK_REPLY")).toBe(true);
    // Never a schema failure, never a repair.
    expect(receipts.some((receipt) => receipt.attempt === "repair")).toBe(false);
  });

  it("honours Retry-After on a 429 within the configured cap", async () => {
    const limited = new Response("slow down", { status: 429, headers: { "Retry-After": "5" } });
    const transport = vi
      .fn()
      .mockResolvedValueOnce(limited)
      .mockResolvedValueOnce(reply('{"ok":true}'));
    const { llm, waits } = harness(transport);
    await call(llm, new LlmRunRecorder("429"));
    expect(waits).toEqual([5_000]);
    expect(transportBackoffMs({ base_delay_ms: 1_000, max_delay_ms: 16_000 }, 0, 600_000)).toBe(
      16_000,
    );
    expect(transportBackoffMs({ base_delay_ms: 1_000, max_delay_ms: 16_000 }, 6, null)).toBe(
      16_000,
    );
  });

  it("releases a failed response body before retrying", async () => {
    let cancelled = 0;
    const failing = () =>
      new Response(
        new ReadableStream({
          pull: (controller) => controller.enqueue(new TextEncoder().encode("overloaded ")),
          cancel: () => {
            cancelled += 1;
          },
        }),
        { status: 503 },
      );
    const transport = vi
      .fn()
      .mockImplementationOnce(() => Promise.resolve(failing()))
      .mockImplementationOnce(() => Promise.resolve(reply('{"ok":true}')));
    await call(harness(transport).llm, new LlmRunRecorder("cancel"));
    expect(cancelled).toBe(1);
  });

  it("keeps a finish other than stop typed as truncation and never retries it", async () => {
    const transport = vi.fn().mockResolvedValue(reply('{"ok":', "length"));
    const recorder = new LlmRunRecorder("truncated");
    const { llm } = harness(transport);
    await expect(call(llm, recorder)).rejects.toBeInstanceOf(DeepSeekOutputTruncatedError);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(recorder.providerAttemptReceipts().map((receipt) => receipt.outcome)).toEqual([
      "OUTPUT_TRUNCATED",
    ]);
  });

  it("types a spend-ledger I/O failure as infrastructure, not dispatched and not a schema failure", async () => {
    writeFileSync(join(dir, "spend-ledger.json"), "{not json");
    const transport = vi.fn();
    const recorder = new LlmRunRecorder("ledger");
    const { llm } = harness(transport);
    const failure = await call(llm, recorder).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SpendLedgerIoError);
    expect((failure as SpendLedgerIoError).code).toBe("SPEND_LEDGER_IO_ERROR");
    expect(transport).not.toHaveBeenCalled();
    expect(recorder.providerAttemptReceipts()).toEqual([
      expect.objectContaining({
        outcome: "SPEND_LEDGER_ERROR",
        dispatched: false,
        cost_usd: 0,
        duration_ms: null,
      }),
    ]);
  });
});

describe("DeepSeek pinned temperature per operation", () => {
  it("sends each operation's pinned temperature and records it on the receipt", async () => {
    const expected: Record<BuildIntelligenceOperation, number> = {
      SEO_CONTENT_BLUEPRINT: 0.3,
      STRUCTURED_CONTENT_GENERATION: 0.7,
      CONTENT_VALIDATION: 0,
    };
    for (const operation of Object.keys(
      DEEPSEEK_PROVIDER_POLICIES,
    ) as BuildIntelligenceOperation[]) {
      const transport = vi.fn().mockImplementation(() => Promise.resolve(reply('{"ok":true}')));
      const recorder = new LlmRunRecorder(`temp-${operation}`);
      await call(harness(transport).llm, recorder, operation);
      const body = JSON.parse(String((transport.mock.calls[0] as [string, RequestInit])[1].body));
      expect(body.temperature, operation).toBe(expected[operation]);
      expect(recorder.providerAttemptReceipts()[0]?.temperature, operation).toBe(
        expected[operation],
      );
    }
  });
});

describe("DeepSeek models and pricing from configuration", () => {
  it("prices a configured model and refuses one with no configured pricing", async () => {
    const configFile = join(dir, "provider.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        ...DEFAULT_DEEPSEEK_PROVIDER_CONFIG,
        default_model: "deepseek-next",
        models: { "deepseek-next": { input_per_mtok: 2, output_per_mtok: 8 } },
      }),
    );
    const env = { DEEPSEEK_API_KEY: "test-key", [DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]: configFile };
    const transport = vi.fn().mockImplementation(() => Promise.resolve(reply('{"ok":true}')));
    const recorder = new LlmRunRecorder("configured");
    await call(harness(transport, { env }).llm, recorder);
    const receipt = recorder.providerAttemptReceipts()[0];
    expect(receipt?.model).toBe("deepseek-next");
    expect(receipt?.cost_usd).toBeCloseTo((1_000 * 2 + 100 * 8) / 1_000_000, 12);

    // The shipped default model is not priced by this configuration: refused.
    const refusedTransport = vi.fn();
    const refused = harness(refusedTransport, {
      env: { ...env, DEEPSEEK_MODEL: "deepseek-v4-pro" },
    });
    await expect(call(refused.llm, new LlmRunRecorder("refused"))).rejects.toBeInstanceOf(
      TaskValidationError,
    );
    expect(refusedTransport).not.toHaveBeenCalled();
  });

  it("fails closed on an unreadable or invalid configuration file", () => {
    expect(() =>
      loadDeepSeekProviderConfig({
        [DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]: join(dir, "missing.json"),
      }),
    ).toThrow(DeepSeekProviderConfigError);
    const invalid = join(dir, "invalid.json");
    writeFileSync(
      invalid,
      JSON.stringify({
        ...DEFAULT_DEEPSEEK_PROVIDER_CONFIG,
        transport_retry: { max_retries: 50, base_delay_ms: 1, max_delay_ms: 2 },
      }),
    );
    expect(() =>
      loadDeepSeekProviderConfig({ [DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]: invalid }),
    ).toThrow(DeepSeekProviderConfigError);
  });
});

describe("validateDeepSeekProviderConfig — boot-time check", () => {
  const failure = (env: NodeJS.ProcessEnv) => {
    try {
      validateDeepSeekProviderConfig(env);
    } catch (error) {
      return error as DeepSeekProviderConfigError;
    }
    throw new Error("expected the configuration to be refused");
  };
  const withConfig = (document: unknown) => {
    const file = join(dir, `provider-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, typeof document === "string" ? document : JSON.stringify(document));
    return file;
  };

  it("accepts the shipped default and a valid configured file", () => {
    expect(validateDeepSeekProviderConfig({})).toBe(DEFAULT_DEEPSEEK_PROVIDER_CONFIG);
    const file = withConfig(DEFAULT_DEEPSEEK_PROVIDER_CONFIG);
    expect(
      validateDeepSeekProviderConfig({ [DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]: file }).default_model,
    ).toBe(DEFAULT_DEEPSEEK_PROVIDER_CONFIG.default_model);
  });

  it("names the path and reason for a missing file", () => {
    const file = join(dir, "absent.json");
    const error = failure({ [DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]: file });
    expect(error).toBeInstanceOf(DeepSeekProviderConfigError);
    expect(error.reason).toBe("missing_file");
    expect(error.path).toBe(file);
    expect(error.message).toContain(file);
  });

  it("names the path and reason for an unreadable file", () => {
    // A directory exists but cannot be read as a file.
    const error = failure({ [DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]: dir });
    expect(error.reason).toBe("unreadable");
    expect(error.path).toBe(dir);
  });

  it("names the path and reason for a file that is not JSON", () => {
    const file = withConfig("{not json");
    const error = failure({ [DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]: file });
    expect(error.reason).toBe("not_json");
    expect(error.path).toBe(file);
  });

  it("names the path, reason and field for a schema-invalid file", () => {
    const file = withConfig({
      ...DEFAULT_DEEPSEEK_PROVIDER_CONFIG,
      transport_retry: { max_retries: 50, base_delay_ms: 1, max_delay_ms: 2 },
    });
    const error = failure({ [DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]: file });
    expect(error.reason).toBe("schema_invalid");
    expect(error.path).toBe(file);
    expect(error.message).toContain("transport_retry.max_retries");
  });

  it("refuses a default or explicit model the configuration does not price", () => {
    const file = withConfig({
      ...DEFAULT_DEEPSEEK_PROVIDER_CONFIG,
      default_model: "deepseek-unpriced",
    });
    const unpricedDefault = failure({ [DEEPSEEK_PROVIDER_CONFIG_PATH_ENV]: file });
    expect(unpricedDefault.reason).toBe("model_without_pricing");
    expect(unpricedDefault.path).toBe(file);
    expect(unpricedDefault.message).toContain("deepseek-unpriced");

    const unpricedExplicit = failure({ DEEPSEEK_MODEL: "deepseek-other" });
    expect(unpricedExplicit.reason).toBe("model_without_pricing");
    expect(unpricedExplicit.path).toBeNull();
    // The adapter's lazy use skips the model check; per-call refusal owns it.
    expect(() =>
      validateDeepSeekProviderConfig(
        { DEEPSEEK_MODEL: "deepseek-other" },
        { requireModelPricing: false },
      ),
    ).not.toThrow();
  });
});
