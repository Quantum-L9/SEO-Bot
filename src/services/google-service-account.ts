/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Google service-account authentication (OAuth 2.0 server-to-server, RFC 7523
 * JWT bearer), shared by the Search Console callers: sitemap submission
 * (search-submission.ts) and search analytics (search-measurement). Each caller
 * passes the narrowest scope its API accepts. No error raised here carries the
 * credential, a path to it, or a token.
 *
 * With a `subject` the account acts as that user of a Google Workspace domain. Google
 * allows it only where the domain's administrator has authorized this account for
 * exactly the scope asked (domain-wide delegation,
 * developers.google.com/identity/protocols/oauth2/service-account; read 2027-01-02).
 */

import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SEARCH_CONSOLE_API = "https://www.googleapis.com/webmasters/v3/sites";
export const SEARCH_CONSOLE_SCOPE = "https://www.googleapis.com/auth/webmasters";
/** Accepted by searchanalytics.query (webmaster-tools/v1/searchanalytics/query, "Authorization"). */
export const SEARCH_CONSOLE_READONLY_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

export interface ServiceAccount {
  client_email: string;
  private_key: string;
}

/**
 * Google's token endpoint refused the service account. Names the HTTP status and Google's
 * own word for it: `unauthorized_client` means that no administrator authorized the account
 * to act as the user, `invalid_grant` that the key or the user is unknown.
 */
export class GoogleTokenExchangeError extends Error {
  readonly code = "GOOGLE_TOKEN_EXCHANGE_FAILED";
  constructor(
    readonly httpStatus: number,
    reason: string | null = null,
  ) {
    super(`token exchange returned HTTP ${httpStatus}${reason ? ` (${reason})` : ""}`);
    this.name = "GoogleTokenExchangeError";
  }
}

const readUtf8 = (path: string) => readFile(path, "utf8");

/** GOOGLE_SERVICE_ACCOUNT_JSON holds the key inline or names a file (see .env.example). */
export async function loadServiceAccount(
  raw: string | undefined,
  readFileImpl: (path: string) => Promise<string> = readUtf8,
): Promise<ServiceAccount> {
  if (!raw) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not configured");
  let text = raw;
  if (!raw.trim().startsWith("{")) {
    try {
      text = await readFileImpl(raw);
    } catch {
      // The file system error quotes the path, which is the raw value: a key
      // pasted in the wrong shape would be echoed whole.
      throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON names a file that cannot be read");
    }
  }
  let parsed: Partial<ServiceAccount>;
  try {
    parsed = JSON.parse(text) as Partial<ServiceAccount>;
  } catch {
    // never echo the credential: report only that it is unusable
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON");
  }
  if (typeof parsed.client_email !== "string" || typeof parsed.private_key !== "string") {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not a service account key");
  }
  return { client_email: parsed.client_email, private_key: parsed.private_key };
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** Signs the RS256 service-account assertion (Google OAuth 2.0 for server-to-server). */
export function signServiceAccountAssertion(
  account: ServiceAccount,
  nowSeconds: number,
  scope: string,
  subject?: string,
): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: account.client_email,
      ...(subject ? { sub: subject } : {}),
      scope,
      aud: GOOGLE_TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${base64url(signer.sign(account.private_key))}`;
}

/** Exchanges the configured service account for a bearer token through the caller's guarded `send`. */
export async function googleAuthorizationHeader(input: {
  serviceAccountJson: string | undefined;
  scope: string;
  /** The Workspace user to act as. Absent: the service account itself. */
  subject?: string;
  now: Date;
  send: (url: string, init: RequestInit) => Promise<Response>;
  readFileImpl?: (path: string) => Promise<string>;
}): Promise<{ authorization: string }> {
  const account = await loadServiceAccount(input.serviceAccountJson, input.readFileImpl);
  const assertion = signServiceAccountAssertion(
    account,
    Math.floor(input.now.getTime() / 1000),
    input.scope,
    input.subject,
  );
  const res = await input.send(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const refusal = (await res.json().catch(() => null)) as { error?: unknown } | null;
    const reason = refusal?.error;
    throw new GoogleTokenExchangeError(
      res.status,
      typeof reason === "string" && /^[a-z_]{1,40}$/.test(reason) ? reason : null,
    );
  }
  // A JSON parse error quotes the body it could not read, so it is not passed on.
  const token = (await res.json().catch(() => null)) as { access_token?: unknown } | null;
  if (typeof token?.access_token !== "string")
    throw new Error("token exchange returned no access_token");
  return { authorization: `Bearer ${token.access_token}` };
}
