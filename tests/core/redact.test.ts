/* L9_META
 * layer: test
 * role: core_unit_test
 * status: active
 */

import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { buildLoggerOptions } from "../../src/core/logger.js";
import { redactText, safeErrorSummary } from "../../src/core/redact.js";

/** A logger built with the production options, writing JSON lines to memory. */
function captureLogger(): { logger: pino.Logger; lines: () => string[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const logger = pino(buildLoggerOptions({ BOT_LOG_LEVEL: "debug" }), stream);
  return { logger, lines: () => chunks.join("").trim().split("\n") };
}

/** The shape an axios error has: the request config travels with it. */
function httpClientError(): Error {
  const error = new Error("Request failed with status code 401") as Error & {
    code: string;
    config: unknown;
    response: unknown;
  };
  error.name = "AxiosError";
  error.code = "ERR_BAD_REQUEST";
  error.config = {
    url: "https://api.example.com/v1/run?key=AIza-secret-key",
    headers: { Authorization: "Bearer sk-live-secret", "X-Goog-Api-Key": "AIza-secret-key" },
  };
  error.response = { status: 401, config: error.config };
  return error;
}

describe("logger redaction", () => {
  it("a log line produced from an error carrying an Authorization header shows it redacted", () => {
    const { logger, lines } = captureLogger();
    logger.error({ error: httpClientError() }, "provider call failed");
    const line = lines().at(-1) ?? "";

    expect(line).not.toContain("sk-live-secret");
    expect(line).not.toContain("AIza-secret-key");
    const parsed = JSON.parse(line);
    expect(parsed.error).toEqual({
      name: "AxiosError",
      message: "Request failed with status code 401",
      code: "ERR_BAD_REQUEST",
      status: 401,
    });
  });

  it("censors credential fields and Authorization headers in plain log objects", () => {
    const { logger, lines } = captureLogger();
    logger.info(
      {
        password: "pw",
        apiKey: "k",
        headers: { authorization: "Bearer abc" },
        request: { headers: { Authorization: "Basic xyz" }, token: "t" },
        clientId: "client-1",
      },
      "outgoing",
    );
    const parsed = JSON.parse(lines().at(-1) ?? "{}");
    expect(parsed.password).toBe("[REDACTED]");
    expect(parsed.apiKey).toBe("[REDACTED]");
    expect(parsed.headers.authorization).toBe("[REDACTED]");
    expect(parsed.request.headers.Authorization).toBe("[REDACTED]");
    expect(parsed.request.token).toBe("[REDACTED]");
    expect(parsed.clientId).toBe("client-1");
  });

  it("scrubs an error message string passed as `error`", () => {
    const { logger, lines } = captureLogger();
    logger.warn({ error: "POST https://api.telegram.org/bot123:AAH-x_y/sendMessage failed" }, "x");
    expect(lines().at(-1)).not.toContain("123:AAH-x_y");
  });
});

describe("redactText", () => {
  it.each([
    ["Bearer abc.def", "Bearer [REDACTED]"],
    ["https://x.test/v1?key=AIza123&url=a", "https://x.test/v1?key=[REDACTED]&url=a"],
    ["/bot123456:AA-bb_cc/sendMessage", "/bot[REDACTED]/sendMessage"],
    // Built at runtime so no credential-shaped URL is committed.
    [`postgres://${["bot", "pw"].join(":")}@db:5432/seo`, "postgres://[REDACTED]@db:5432/seo"],
  ])("%s", (input, expected) => {
    expect(redactText(input)).toBe(expected);
  });

  it("summarises a non-Error without leaking", () => {
    expect(safeErrorSummary("token=abc")).toEqual({ name: "NonError", message: "token=abc" });
    expect(safeErrorSummary("x?token=abc").message).toBe("x?token=[REDACTED]");
  });
});
