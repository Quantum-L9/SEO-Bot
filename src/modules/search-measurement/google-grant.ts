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
import { isSecureEndpoint } from "../../core/secrets-plane.js";
import {
  GOOGLE_TOKEN_URL,
  SEARCH_CONSOLE_API,
  SEARCH_CONSOLE_READONLY_SCOPE,
} from "../../services/google-service-account.js";
import {
  failureOf,
  reasonOf,
  SearchConsoleError,
  type SearchConsoleSource,
} from "./search-console.js";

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

/** The sealed token also names the consent: each sealing differs, so a later one never matches. */
export interface SearchConsoleGrant {
  sealedRefreshToken: string;
}

/** A reminder is sent this often while a consent does not work. */
export const ALERT_EVERY_DAYS = 7;

export interface GrantStore {
  find(clientId: string): Promise<SearchConsoleGrant | null>;
  /** Replaces the client's grant, unless it is newer than the link it was given with. */
  save(grant: {
    clientId: string;
    sealedRefreshToken: string;
    linkIssuedAt: Date;
    at: Date;
  }): Promise<boolean>;
  /** This grant read data. Changes nothing when a newer one took its place. */
  worked(clientId: string, grant: SearchConsoleGrant, at: Date): Promise<void>;
  /** This grant was refused. True when an alert is due; false also when a newer one took its place. */
  refused(clientId: string, grant: SearchConsoleGrant, at: Date): Promise<boolean>;
}

/** The OAuth client when all three settings are there and usable, else null. */
export function oauthClientOf(config: {
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_REDIRECT_URL?: string;
}): OAuthClient | null {
  const id = config.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const secret = config.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const redirectUrl = config.GOOGLE_OAUTH_REDIRECT_URL?.trim();
  if (!id || !secret || secret.length < 16 || !redirectUrl) return null;
  return isSecureEndpoint(redirectUrl, true) ? { id, secret, redirectUrl } : null;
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

/** Where the operator gives the consent for one client. Holds no secret; works for a week, once. */
export function consentUrl(client: OAuthClient, clientId: string, now: Date): string {
  const payload = `${clientId}.${now.getTime()}`;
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

export interface ConsentLink {
  clientId: string;
  issuedAt: Date;
}

/** What a link was made for, or null when this server did not make it or it is too old. */
export function linkOfState(client: OAuthClient, state: string, now: Date): ConsentLink | null {
  const [clientId, issued, given, ...rest] = state.split(".");
  if (!clientId || !issued || !given || rest.length > 0) return null;
  const expected = Buffer.from(signature(client, `${clientId}.${issued}`));
  const presented = Buffer.from(given);
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return null;
  const issuedAt = new Date(Number(issued));
  return now.getTime() - issuedAt.getTime() < LINK_DAYS * 86_400_000
    ? { clientId, issuedAt }
    : null;
}

type TokenAnswer = { access_token?: unknown; refresh_token?: unknown; scope?: unknown };

/** Google's own word for a refusal, kept only when it is a bare identifier. */
const wordOf = (body: unknown): string | null => {
  const word = (body as { error?: unknown } | null)?.error;
  return typeof word === "string" && /^[a-z_]{1,40}$/.test(word) ? word : null;
};

/** What Google answers when the consent itself is over; anything else is this server's fault. */
const ENDED = new Set(["invalid_grant", "admin_policy_enforced"]);

/**
 * One call to the token endpoint. An error names the status and Google's word, nothing else.
 * `unauthorized` means that the consent ended; a refusal of this server's own OAuth client is
 * `not_configured`, because no new consent would help.
 */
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
      word !== null && ENDED.has(word)
        ? "unauthorized"
        : response.status === 429 || response.status >= 500
          ? "unavailable"
          : "not_configured",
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
  | "property_not_visible"
  /** The link was used, or a newer one was. */
  | "link_used";

/**
 * Turns Google's answer into a stored grant. Nothing is kept unless the grant is for reading
 * Search Console only and its user can see this client's property: whoever opens a link can
 * therefore only ever connect the client it was made for, with an account that may read it.
 */
export async function acceptConsent(input: {
  client: OAuthClient;
  link: ConsentLink;
  property: string;
  code: string;
  store: GrantStore;
  send: GoogleSend;
  now: Date;
}): Promise<{ connected: true } | { connected: false; reason: ConsentRefusal }> {
  const { client, link, property, store, send } = input;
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
  if (!site.ok) {
    const reason = await reasonOf(site);
    const failure = failureOf(site.status, reason);
    if (failure === "forbidden" || site.status === 404)
      return { connected: false, reason: "property_not_visible" };
    throw new SearchConsoleError(
      failure,
      `Search Console: HTTP ${site.status}${reason ? ` (${reason})` : ""}`,
      site.status,
    );
  }
  const found = (await site.json().catch(() => null)) as { permissionLevel?: unknown } | null;
  if (typeof found?.permissionLevel !== "string" || !READING_LEVELS.has(found.permissionLevel))
    return { connected: false, reason: "property_not_visible" };

  const saved = await store.save({
    clientId: link.clientId,
    sealedRefreshToken: sealToken(client, link.clientId, answer.refresh_token),
    linkIssuedAt: link.issuedAt,
    at: input.now,
  });
  return saved ? { connected: true } : { connected: false, reason: "link_used" };
}

/** Access for one run with the client's grant. */
export async function renewAccess(
  client: OAuthClient,
  clientId: string,
  grant: SearchConsoleGrant,
  send: GoogleSend,
): Promise<{ authorization: string }> {
  const token = openToken(client, clientId, grant.sealedRefreshToken);
  if (token === null)
    throw new SearchConsoleError(
      "unauthorized",
      "the stored consent does not open: the OAuth client's secret was changed after it was given",
    );
  return bearer(
    await askForToken(client, { grant_type: "refresh_token", refresh_token: token }, send),
  );
}

/**
 * Notices when a consent stops working: Google ended it, or its user lost the property. Then a
 * new consent is the only help, and `alert` is called, again each week until there is one. A
 * fault that passes, or one of this server, is no such case.
 */
export function watchConsent(
  source: SearchConsoleSource,
  watch: {
    clientId: string;
    grant: SearchConsoleGrant;
    store: GrantStore;
    now: () => Date;
    alert: (reason: string) => Promise<void>;
  },
): SearchConsoleSource {
  const { clientId, grant, store, now } = watch;
  let known = false;
  return {
    async query(input) {
      try {
        const rows = await source.query(input);
        if (!known) await store.worked(clientId, grant, now());
        known = true;
        return rows;
      } catch (error) {
        const ended =
          error instanceof SearchConsoleError &&
          (error.code === "unauthorized" || error.code === "forbidden");
        if (ended && (await store.refused(clientId, grant, now())))
          await watch.alert(error.message);
        throw error;
      }
    },
  };
}
