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
  // Authorization header values: `Bearer abc`, `Basic abc`.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`],
  // Telegram bot tokens in an API path: /bot123456:ABC-xyz/
  [/\/bot\d+:[A-Za-z0-9_-]+/g, `/bot${REDACTED}`],
  // Credential query parameters: ?key=..., &token=..., api_key=...
  [
    /([?&](?:key|api_key|apikey|token|access_token|secret|password|sig|signature)=)[^&#\s"']+/gi,
    `$1${REDACTED}`,
  ],
  // Userinfo in a URL: scheme://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${REDACTED}@`],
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
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") summary.code = String(code);
  const status = (error as { response?: { status?: unknown }; status?: unknown }).response?.status;
  if (typeof status === "number") summary.status = status;
  return summary;
}

/** The message alone, scrubbed: for call sites that log `error: message`. */
export function safeErrorMessage(error: unknown): string {
  return safeErrorSummary(error).message;
}
