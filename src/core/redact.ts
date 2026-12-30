/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Credential redaction for logs and error text.
 *
 * Two layers, used by the logger (`logger.ts`) and by call sites that build a
 * message from a provider error:
 *
 *  - `LOG_REDACT_PATHS`: credential-shaped fields and Authorization headers are
 *    censored wherever a log object carries them (top level or one level deep,
 *    and on the request config an HTTP client error carries).
 *  - `safeErrorSummary`: a raw error object is never logged whole. HTTP client
 *    errors (axios) carry the request config — headers, URL with query string,
 *    body — so only name, code, HTTP status and a scrubbed message are kept.
 *
 * A failed database query names every value it was given in its message
 * (drizzle's DrizzleQueryError: `Failed query: … params: …`), and a mail server's
 * refusal names the address. `redactText` takes both out. `redactForLog` applies
 * it to every text of a log line, and `redactError` to an error that something
 * else stores, as the job queue does.
 */

export const REDACTED = "[REDACTED]";

const CREDENTIAL_FIELDS = [
  "authorization",
  "Authorization",
  "password",
  "passwd",
  "secret",
  "clientSecret",
  "client_secret",
  "token",
  "accessToken",
  "access_token",
  "apiKey",
  "api_key",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "Cookie",
];

export const LOG_REDACT_PATHS: string[] = [
  ...CREDENTIAL_FIELDS.map((field) => `["${field}"]`),
  ...CREDENTIAL_FIELDS.map((field) => `*["${field}"]`),
  ...CREDENTIAL_FIELDS.map((field) => `headers["${field}"]`),
  ...CREDENTIAL_FIELDS.map((field) => `*.headers["${field}"]`),
  ...CREDENTIAL_FIELDS.map((field) => `*.config.headers["${field}"]`),
];

const TEXT_PATTERNS: Array<[RegExp, string]> = [
  // The values of a failed query, to the end of the text: a value can hold line breaks.
  [/(\bFailed query: [\s\S]*?\nparams: )[\s\S]*/g, `$1${REDACTED}`],
  // Userinfo in a URL: scheme://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${REDACTED}@`],
  // E-mail addresses.
  [/[\w.%+-]{1,64}@(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}\b/gi, "[e-mail]"],
  // Authorization header values: `Bearer abc`, `Basic abc`.
  [/\b(Bearer|Basic|Token)\s+[\w.~+/=-]+/gi, `$1 ${REDACTED}`],
  // Telegram bot tokens in an API path: /bot123456:ABC-xyz/
  [/\/bot\d+:[A-Za-z0-9_-]+/g, `/bot${REDACTED}`],
  // Credential query parameters: ?key=..., &token=..., api_key=...
  [
    /([?&](?:key|api_key|apikey|token|access_token|secret|password|sig|signature)=)[^&#\s"']+/gi,
    `$1${REDACTED}`,
  ],
];

/** Scrub credential-shaped substrings from free text (an error message). */
export function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of TEXT_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export type SafeErrorSummary = {
  name: string;
  message: string;
  code?: string;
  status?: number;
};

/**
 * What may be logged about an error: never the object itself, which for an
 * HTTP client error carries the request headers and the full URL.
 */
export function safeErrorSummary(error: unknown): SafeErrorSummary {
  if (!(error instanceof Error)) {
    return { name: "NonError", message: redactText(String(error)) };
  }
  const summary: SafeErrorSummary = { name: error.name, message: redactText(error.message) };
  const code = (error as { code?: unknown }).code ?? causeCode(error);
  if (typeof code === "string" || typeof code === "number") summary.code = String(code);
  const status = (error as { response?: { status?: unknown }; status?: unknown }).response?.status;
  if (typeof status === "number") summary.status = status;
  return summary;
}

/** What a failed query failed on (a PostgreSQL error code): drizzle's own message leaves it out. */
function causeCode(error: Error): string | undefined {
  const code = (error.cause as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/** The message alone, scrubbed, with its cause's code: for call sites that log or store it. */
export function safeErrorMessage(error: unknown): string {
  const { message } = safeErrorSummary(error);
  const code = error instanceof Error ? causeCode(error) : undefined;
  return code ? `${message} (cause: ${code})` : message;
}

/** Deepest nesting of a log line that is read; anything below is left out, not let through. */
const MAX_DEPTH = 6;

/** A log line's values with every text scrubbed and every error reduced to its summary. */
export function redactForLog(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactText(value);
  if (value instanceof Error) return safeErrorSummary(value);
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  if (depth >= MAX_DEPTH) return "[nested too deep to log]";
  if (Array.isArray(value)) return value.map((item) => redactForLog(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactForLog(item, depth + 1)]),
  );
}

/**
 * Scrub an error in place, its stack and its causes included, and return it. For an error
 * that is thrown on to code that stores it: its class must stay what the receiver tests for.
 */
export function redactError(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error) || depth >= MAX_DEPTH) return error;
  const { message, stack } = error;
  const safe = safeErrorMessage(error);
  if (stack !== undefined) {
    // The frames follow the message, whose own lines may look like frames.
    const at = stack.indexOf(message);
    const frames = at < 0 ? "" : stack.slice(at + message.length);
    error.stack = `${error.name}: ${safe}${frames}`;
  }
  error.message = safe;
  if ("params" in error) error.params = REDACTED;
  redactError(error.cause, depth + 1);
  return error;
}
