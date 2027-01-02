/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * A client's Search Console, read with the consent of one Google user (ADR-0030).
 *
 * The operator opens the link of `consentUrl`, signs in and allows reading. Google sends the
 * answer to this server, which exchanges it for a refresh token and keeps that token sealed,
 * for that client only. Every run then renews its access by itself.
 *
 * From developers.google.com/identity/protocols/oauth2 and .../web-server (read 2027-01-02):
 *   - `access_type=offline` with `prompt=consent` returns a refresh token each time;
 *   - it ends when the user revokes it, when it was unused for six months, and after seven days
 *     while an external app is in "Testing"; the app must therefore be "In production";
 *   - a renewal that Google refuses for good answers `invalid_grant`.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  GOOGLE_TOKEN_URL,
  SEARCH_CONSOLE_API,
  SEARCH_CONSOLE_READONLY_SCOPE,
} from "../../services/google-service-account.js";
import { SearchConsoleError } from "./search-console.js";

const CONSENT_URL = "https://accounts.google.com/o/oauth2/v2/auth";
/** How long a consent link works. */
export const LINK_DAYS = 7;
const READING_LEVELS = new Set(["siteOwner", "siteFullUser", "siteRestrictedUser"]);

export type GoogleSend = (url: string, init: RequestInit) => Promise<Response>;

/** The OAuth client this server is at Google, and where Google sends an answer. */
export interface OAuthClient {
  id: string;
  secret: string;
  redirectUrl: string;
}

export interface SearchConsoleGrant {
  sealedRefreshToken: string;
  /** When Google first refused to renew it; null while it works. */
  refusedAt: Date | null;
}

export interface GrantStore {
  find(clientId: string): Promise<SearchConsoleGrant | null>;
  /** Replaces the client's grant. */
  save(clientId: string, sealedRefreshToken: string, at: Date): Promise<void>;
  renewed(clientId: string, at: Date): Promise<void>;
  /** True when this is the first refusal of this grant. */
  refused(clientId: string, at: Date): Promise<boolean>;
}

/** The OAuth client when all three settings are there, else null. */
export function oauthClientOf(config: {
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_REDIRECT_URL?: string;
}): OAuthClient | null {
  const {
    GOOGLE_OAUTH_CLIENT_ID: id,
    GOOGLE_OAUTH_CLIENT_SECRET: secret,
    GOOGLE_OAUTH_REDIRECT_URL: redirectUrl,
  } = config;
  return id && secret && redirectUrl ? { id, secret, redirectUrl } : null;
}

/**
 * Keys come from the OAuth client's secret, which the vault holds and the database does not. A
 * refresh token is of no use without that secret anyway, so a new secret needs new consent.
 */
const keyFor = (client: OAuthClient, purpose: "link" | "token"): Buffer =>
  Buffer.from(
    hkdfSync("sha256", client.secret, client.id, `seo-bot/search-console/${purpose}/v1`, 32),
  );

/** AES-256-GCM, bound to the client: a token copied to another client's row does not open. */
export function sealToken(client: OAuthClient, clientId: string, token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(client, "token"), iv);
  cipher.setAAD(Buffer.from(clientId));
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

export function openToken(client: OAuthClient, clientId: string, sealed: string): string | null {
  const raw = Buffer.from(sealed.startsWith("v1.") ? sealed.slice(3) : "", "base64url");
  if (raw.length <= 28) return null;
  try {
    const opener = createDecipheriv("aes-256-gcm", keyFor(client, "token"), raw.subarray(0, 12), {
      authTagLength: 16,
    });
    opener.setAAD(Buffer.from(clientId));
    opener.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([opener.update(raw.subarray(28)), opener.final()]).toString("utf8");
  } catch {
    return null;
  }
}

const signature = (client: OAuthClient, payload: string): string =>
  createHmac("sha256", keyFor(client, "link")).update(payload).digest("base64url");

/** Where the operator gives the consent for one client. Holds no secret; works for a week. */
export function consentUrl(client: OAuthClient, clientId: string, now: Date): string {
  const expires = Math.floor(now.getTime() / 1000) + LINK_DAYS * 86_400;
  const payload = `${clientId}.${expires}`;
  const query = new URLSearchParams({
    client_id: client.id,
    redirect_uri: client.redirectUrl,
    response_type: "code",
    scope: SEARCH_CONSOLE_READONLY_SCOPE,
    access_type: "offline",
    prompt: "consent",
    state: `${payload}.${signature(client, payload)}`,
  });
  return `${CONSENT_URL}?${query}`;
}

/** The client a link was made for, or null when this server did not make it or it is too old. */
export function clientOfState(client: OAuthClient, state: string, now: Date): string | null {
  const [clientId, expires, given, ...rest] = state.split(".");
  if (!clientId || !expires || !given || rest.length > 0) return null;
  const expected = Buffer.from(signature(client, `${clientId}.${expires}`));
  const presented = Buffer.from(given);
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return null;
  return Number(expires) * 1000 > now.getTime() ? clientId : null;
}

type TokenAnswer = { access_token?: unknown; refresh_token?: unknown; scope?: unknown };

/** Google's own word for a refusal, kept only when it is a bare identifier. */
const wordOf = (body: unknown): string | null => {
  const word = (body as { error?: unknown } | null)?.error;
  return typeof word === "string" && /^[a-z_]{1,40}$/.test(word) ? word : null;
};

/** One call to the token endpoint. An error names the status and Google's word, nothing else. */
async function askForToken(
  client: OAuthClient,
  grant: Record<string, string>,
  send: GoogleSend,
): Promise<TokenAnswer> {
  let response: Response;
  try {
    response = await send(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...grant,
        client_id: client.id,
        client_secret: client.secret,
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new SearchConsoleError("unavailable", "Google's sign-in could not be reached");
  }
  const body = (await response.json().catch(() => null)) as TokenAnswer | null;
  if (!response.ok) {
    const word = wordOf(body);
    throw new SearchConsoleError(
      response.status === 429 || response.status >= 500 ? "unavailable" : "unauthorized",
      `Google's sign-in refused: HTTP ${response.status}${word ? ` (${word})` : ""}`,
      response.status,
    );
  }
  if (typeof body?.access_token !== "string")
    throw new SearchConsoleError("invalid_response", "Google's sign-in returned no access token");
  return body;
}

const bearer = (answer: TokenAnswer) => ({ authorization: `Bearer ${answer.access_token}` });

export type ConsentRefusal =
  /** More or less than reading Search Console was allowed. */
  | "other_scope"
  /** Google gave no lasting access. */
  | "no_lasting_access"
  /** The Google user who allowed it cannot see this client's property. */
  | "property_not_visible";

/**
 * Turns Google's answer into a stored grant. Nothing is kept unless the grant is for reading
 * Search Console only and its user can see this client's property: whoever opens a link can
 * therefore only ever connect the client it was made for, with an account that may read it.
 */
export async function acceptConsent(input: {
  client: OAuthClient;
  clientId: string;
  property: string;
  code: string;
  store: GrantStore;
  send: GoogleSend;
  now: Date;
}): Promise<{ connected: true } | { connected: false; reason: ConsentRefusal }> {
  const { client, clientId, property, store, send } = input;
  const answer = await askForToken(
    client,
    { grant_type: "authorization_code", code: input.code, redirect_uri: client.redirectUrl },
    send,
  );
  if (answer.scope !== SEARCH_CONSOLE_READONLY_SCOPE)
    return { connected: false, reason: "other_scope" };
  if (typeof answer.refresh_token !== "string")
    return { connected: false, reason: "no_lasting_access" };

  const site = await send(`${SEARCH_CONSOLE_API}/${encodeURIComponent(property)}`, {
    method: "GET",
    headers: bearer(answer),
    signal: AbortSignal.timeout(30_000),
  });
  if (site.status === 429 || site.status >= 500)
    throw new SearchConsoleError("unavailable", `Search Console: HTTP ${site.status}`, site.status);
  const { permissionLevel } = ((site.ok ? await site.json().catch(() => null) : null) ?? {}) as {
    permissionLevel?: unknown;
  };
  if (typeof permissionLevel !== "string" || !READING_LEVELS.has(permissionLevel))
    return { connected: false, reason: "property_not_visible" };

  await store.save(clientId, sealToken(client, clientId, answer.refresh_token), input.now);
  return { connected: true };
}

/**
 * Access for one run with the client's grant. `onRefused` is called once per grant, when Google
 * will not renew it any more: then only new consent helps.
 */
export async function renewAccess(input: {
  client: OAuthClient;
  clientId: string;
  grant: SearchConsoleGrant;
  store: GrantStore;
  send: GoogleSend;
  now: Date;
  onRefused: () => Promise<void>;
}): Promise<{ authorization: string }> {
  const { client, clientId, grant, store, now } = input;
  const refuse = async (error: SearchConsoleError): Promise<never> => {
    if (await store.refused(clientId, now)) await input.onRefused();
    throw error;
  };
  const token = openToken(client, clientId, grant.sealedRefreshToken);
  if (token === null)
    return refuse(
      new SearchConsoleError("unauthorized", "the stored Search Console consent does not open"),
    );
  let answer: TokenAnswer;
  try {
    answer = await askForToken(
      client,
      { grant_type: "refresh_token", refresh_token: token },
      input.send,
    );
  } catch (error) {
    if (error instanceof SearchConsoleError && error.code === "unauthorized") return refuse(error);
    throw error;
  }
  await store.renewed(clientId, now);
  return bearer(answer);
}
