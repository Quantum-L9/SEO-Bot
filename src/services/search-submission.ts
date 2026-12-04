/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Search-engine submission adapters (campaign 10, lane 2).
 *
 * One adapter per mechanism that current official documentation confirms
 * (sources recorded in adr/ADR-0020-mandatory-discoverability.md):
 *   - IndexNow (indexnow.org/documentation): POST JSON {host,key,keyLocation?,urlList}
 *     to the endpoint of a participating engine.
 *   - Bing Webmaster API (learn.microsoft.com/bingwebmaster): JSON POST
 *     `SubmitUrl?apikey=` with {siteUrl,url}.
 *   - Google Search Console API sitemaps.submit
 *     (developers.google.com/webmaster-tools/v1/sitemaps/submit): PUT with an
 *     OAuth token for scope https://www.googleapis.com/auth/webmasters.
 * Google's sitemap ping endpoint is deprecated (Search Central blog, 2023-06-26)
 * and deliberately not implemented.
 *
 * Every adapter is inert unless configured, and dry-run unless
 * SEARCH_SUBMISSION_DRY_RUN=false and NODE_ENV is not "test". Credentials come
 * only from the validated config, which the Infisical secrets plane hydrates
 * (ADR-0009). Nothing here logs a credential.
 */

import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { guardedFetch, type HostLookup, hostSet } from "./outbound-guard.js";

export type SubmissionMechanism = "indexnow" | "bing_webmaster" | "google_search_console_sitemaps";

export interface SubmissionRequest {
  /** Production origin, e.g. https://www.example.com */
  siteUrl: string;
  sitemapUrl: string | null;
  urls: string[];
  /** Search Console property; defaults to `${siteUrl}/` (URL-prefix property). */
  searchConsoleProperty?: string;
}

export type SubmissionResult =
  | { mechanism: SubmissionMechanism; status: "not_configured"; missing: string[] }
  | { mechanism: SubmissionMechanism; status: "dry_run"; planned: PlannedCall[] }
  | { mechanism: SubmissionMechanism; status: "submitted"; responses: number[] }
  | { mechanism: SubmissionMechanism; status: "failed"; responses: number[]; error: string };

export interface PlannedCall {
  method: "POST" | "PUT";
  url: string;
  body?: unknown;
}

export interface SearchSubmissionAdapter {
  readonly mechanism: SubmissionMechanism;
  missingConfiguration(): string[];
  submit(request: SubmissionRequest): Promise<SubmissionResult>;
}

export interface SubmissionConfig {
  NODE_ENV?: string;
  SEARCH_SUBMISSION_DRY_RUN: boolean;
  SEARCH_SUBMISSION_MAX_URLS: number;
  INDEXNOW_ENDPOINT?: string;
  INDEXNOW_KEY?: string;
  INDEXNOW_KEY_LOCATION?: string;
  BING_WEBMASTER_API_KEY?: string;
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;
}

export interface SubmissionDeps {
  fetchImpl?: typeof fetch;
  lookup?: HostLookup;
  now?: () => Date;
  readFileImpl?: (path: string) => Promise<string>;
}

const BING_SUBMIT_URL = "https://ssl.bing.com/webmaster/api.svc/json/SubmitUrl";
const GSC_API = "https://www.googleapis.com/webmasters/v3/sites";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters";
const INDEXNOW_KEY_PATTERN = /^[A-Za-z0-9-]{8,128}$/;

function isDryRun(config: SubmissionConfig): boolean {
  return config.NODE_ENV === "test" || config.SEARCH_SUBMISSION_DRY_RUN;
}

abstract class BaseAdapter implements SearchSubmissionAdapter {
  abstract readonly mechanism: SubmissionMechanism;
  protected readonly fetchImpl: typeof fetch | undefined;
  protected readonly lookup: HostLookup | undefined;

  constructor(
    protected readonly config: SubmissionConfig,
    deps: SubmissionDeps = {},
  ) {
    this.fetchImpl = deps.fetchImpl;
    this.lookup = deps.lookup;
  }

  abstract missingConfiguration(): string[];
  /** The only hosts this adapter may reach (outbound guard allow-list). */
  protected abstract destinationHosts(): string[];

  /** Every request goes through the outbound guard; redirects are never followed. */
  protected send(url: string, init: RequestInit): Promise<Response> {
    return guardedFetch(
      url,
      { ...init, redirect: "manual" },
      {
        allowedHosts: hostSet(this.destinationHosts()),
        fetchImpl: this.fetchImpl,
        lookup: this.lookup,
      },
    );
  }
  protected abstract plan(request: SubmissionRequest): PlannedCall[];

  protected headers(): Promise<Record<string, string>> {
    return Promise.resolve({ "content-type": "application/json; charset=utf-8" });
  }

  async submit(request: SubmissionRequest): Promise<SubmissionResult> {
    const missing = this.missingConfiguration();
    if (missing.length > 0) return { mechanism: this.mechanism, status: "not_configured", missing };
    const planned = this.plan(request);
    if (isDryRun(this.config)) return { mechanism: this.mechanism, status: "dry_run", planned };
    const responses: number[] = [];
    try {
      const headers = await this.headers();
      for (const call of planned) {
        const res = await this.send(call.url, {
          method: call.method,
          headers,
          body: call.body === undefined ? undefined : JSON.stringify(call.body),
          signal: AbortSignal.timeout(30_000),
        });
        responses.push(res.status);
        if (!res.ok && res.status !== 202) {
          return {
            mechanism: this.mechanism,
            status: "failed",
            responses,
            error: `HTTP ${res.status}`,
          };
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { mechanism: this.mechanism, status: "failed", responses, error: message };
    }
    return { mechanism: this.mechanism, status: "submitted", responses };
  }

  protected boundedUrls(request: SubmissionRequest): string[] {
    const origin = new URL(request.siteUrl).origin;
    return request.urls
      .filter((u) => new URL(u).origin === origin)
      .slice(0, this.config.SEARCH_SUBMISSION_MAX_URLS);
  }
}

export class IndexNowAdapter extends BaseAdapter {
  readonly mechanism = "indexnow" as const;

  protected destinationHosts(): string[] {
    const endpoint = this.config.INDEXNOW_ENDPOINT;
    return endpoint ? [new URL(endpoint).hostname] : [];
  }

  missingConfiguration(): string[] {
    const missing: string[] = [];
    if (!this.config.INDEXNOW_ENDPOINT?.startsWith("https://")) missing.push("INDEXNOW_ENDPOINT");
    if (!this.config.INDEXNOW_KEY || !INDEXNOW_KEY_PATTERN.test(this.config.INDEXNOW_KEY)) {
      missing.push("INDEXNOW_KEY");
    }
    return missing;
  }

  protected plan(request: SubmissionRequest): PlannedCall[] {
    const urls = this.boundedUrls(request);
    if (urls.length === 0) return [];
    const body: Record<string, unknown> = {
      host: new URL(request.siteUrl).host,
      key: this.config.INDEXNOW_KEY,
      urlList: urls,
    };
    if (this.config.INDEXNOW_KEY_LOCATION) body.keyLocation = this.config.INDEXNOW_KEY_LOCATION;
    return [{ method: "POST", url: this.config.INDEXNOW_ENDPOINT ?? "", body }];
  }
}

export class BingWebmasterAdapter extends BaseAdapter {
  readonly mechanism = "bing_webmaster" as const;

  protected destinationHosts(): string[] {
    return [new URL(BING_SUBMIT_URL).hostname];
  }

  missingConfiguration(): string[] {
    return this.config.BING_WEBMASTER_API_KEY ? [] : ["BING_WEBMASTER_API_KEY"];
  }

  protected plan(request: SubmissionRequest): PlannedCall[] {
    const endpoint = `${BING_SUBMIT_URL}?apikey=${encodeURIComponent(this.config.BING_WEBMASTER_API_KEY ?? "")}`;
    return this.boundedUrls(request).map((url) => ({
      method: "POST" as const,
      url: endpoint,
      body: { siteUrl: request.siteUrl, url },
    }));
  }
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
}

/** GOOGLE_SERVICE_ACCOUNT_JSON holds the key inline or names a file (see .env.example). */
async function loadServiceAccount(
  raw: string | undefined,
  readFileImpl: (path: string) => Promise<string>,
): Promise<ServiceAccount> {
  if (!raw) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not configured");
  const text = raw.trim().startsWith("{") ? raw : await readFileImpl(raw);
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
export function signServiceAccountAssertion(account: ServiceAccount, nowSeconds: number): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: GSC_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${base64url(signer.sign(account.private_key))}`;
}

export class GoogleSearchConsoleSitemapAdapter extends BaseAdapter {
  readonly mechanism = "google_search_console_sitemaps" as const;

  protected destinationHosts(): string[] {
    return [new URL(GSC_API).hostname, new URL(GOOGLE_TOKEN_URL).hostname];
  }
  private readonly now: () => Date;
  private readonly readFileImpl: (path: string) => Promise<string>;

  constructor(config: SubmissionConfig, deps: SubmissionDeps = {}) {
    super(config, deps);
    this.now = deps.now ?? (() => new Date());
    this.readFileImpl = deps.readFileImpl ?? ((p: string) => readFile(p, "utf8"));
  }

  missingConfiguration(): string[] {
    return this.config.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() ? [] : ["GOOGLE_SERVICE_ACCOUNT_JSON"];
  }

  protected plan(request: SubmissionRequest): PlannedCall[] {
    if (!request.sitemapUrl) return [];
    const property = request.searchConsoleProperty ?? `${new URL(request.siteUrl).origin}/`;
    const url = `${GSC_API}/${encodeURIComponent(property)}/sitemaps/${encodeURIComponent(request.sitemapUrl)}`;
    return [{ method: "PUT", url }];
  }

  protected override async headers(): Promise<Record<string, string>> {
    const account = await loadServiceAccount(
      this.config.GOOGLE_SERVICE_ACCOUNT_JSON,
      this.readFileImpl,
    );
    const assertion = signServiceAccountAssertion(account, Math.floor(this.now().getTime() / 1000));
    const res = await this.send(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`token exchange returned HTTP ${res.status}`);
    const token = (await res.json()) as { access_token?: unknown };
    if (typeof token.access_token !== "string")
      throw new Error("token exchange returned no access_token");
    return { authorization: `Bearer ${token.access_token}` };
  }
}

export function createSubmissionAdapters(
  config: SubmissionConfig,
  deps: SubmissionDeps = {},
): SearchSubmissionAdapter[] {
  return [
    new IndexNowAdapter(config, deps),
    new BingWebmasterAdapter(config, deps),
    new GoogleSearchConsoleSitemapAdapter(config, deps),
  ];
}

/** Runs every adapter; an unconfigured one reports itself instead of being skipped silently. */
export async function submitForIndexing(
  request: SubmissionRequest,
  adapters: SearchSubmissionAdapter[],
): Promise<SubmissionResult[]> {
  const results: SubmissionResult[] = [];
  for (const adapter of adapters) results.push(await adapter.submit(request));
  return results;
}
