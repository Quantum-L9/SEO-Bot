/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Google Search Console performance (searchanalytics.query), read-only.
 *
 * API facts, from developers.google.com/webmaster-tools/v1 (searchanalytics/query,
 * how-tos/all-your-data, errors; retrieved 2026-12-23):
 *   - POST {API}/{siteUrl}/searchAnalytics/query, scope webmasters.readonly;
 *   - dates are Pacific Time and inclusive; a day without data is omitted;
 *   - rowLimit is at most 25,000, paged with startRow until a page is empty, and
 *     at most 50,000 rows exist per day and search type;
 *   - dataState "final" returns finalized data only, typically 2–3 days late.
 *
 * One run asks which days in the lookback have final data, then fetches pages
 * and queries only for the days not stored yet. A late day is therefore picked
 * up by a later run, and a repeated run fetches and writes nothing new.
 */

import {
  GOOGLE_TOKEN_URL,
  GoogleTokenExchangeError,
  googleAuthorizationHeader,
  SEARCH_CONSOLE_API,
  SEARCH_CONSOLE_READONLY_SCOPE,
} from "../../services/google-service-account.js";
import {
  guardedFetch,
  type HostLookup,
  hostSet,
  OutboundBlockedError,
} from "../../services/outbound-guard.js";
import type { PerformanceRow, SearchConsoleStore } from "./store.js";

export const ROW_LIMIT = 25_000;
/** Rows read of one day and dimension. A day with as many stored has more. */
export const MAX_ROWS_PER_DAY = 50_000;
/** Days each run looks back. Covers the reporting lag and a first run's previous-period baseline. */
export const LOOKBACK_DAYS = 28;

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type SearchConsoleFailure =
  | "not_configured"
  | "property_refused"
  | "unauthorized"
  | "forbidden"
  | "rate_limited"
  | "unavailable"
  | "request_refused"
  | "invalid_response";

/** Names the failure, the HTTP status and Google's reason token; never a credential, token or body. */
export class SearchConsoleError extends Error {
  constructor(
    readonly code: SearchConsoleFailure,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "SearchConsoleError";
  }
}

export interface SearchConsoleQuery {
  property: string;
  startDate: string;
  endDate: string;
  dimension: "date" | "page" | "query";
}

export interface SearchConsoleSource {
  query(input: SearchConsoleQuery): Promise<PerformanceRow[]>;
}

export interface SearchConsoleDeps {
  fetchImpl?: typeof fetch;
  lookup?: HostLookup;
  readFileImpl?: (path: string) => Promise<string>;
  now?: () => Date;
  /** Access by a Google user's consent, in place of the service account (google-grant.ts). */
  authorize?: (
    send: (url: string, init: RequestInit) => Promise<Response>,
  ) => Promise<{ authorization: string }>;
}

const ALLOWED_HOSTS = hostSet([
  new URL(SEARCH_CONSOLE_API).hostname,
  new URL(GOOGLE_TOKEN_URL).hostname,
]);

/** A request to Search Console or Google's sign-in, and to no other host. */
export function sendToGoogle(
  url: string,
  init: RequestInit,
  deps: Pick<SearchConsoleDeps, "fetchImpl" | "lookup"> = {},
): Promise<Response> {
  return guardedFetch(
    url,
    { ...init, redirect: "manual" },
    { allowedHosts: ALLOWED_HOSTS, fetchImpl: deps.fetchImpl, lookup: deps.lookup },
  );
}

const QUOTA_REASON = /(limit|quota)exceeded/i;

/** The API is not switched on in the project of the credential: no other user would help. */
const API_OFF = "accessNotConfigured";

export function failureOf(status: number, reason: string | null): SearchConsoleFailure {
  if (reason === API_OFF) return "not_configured";
  if (status === 401) return "unauthorized";
  if (status === 429 || (reason && QUOTA_REASON.test(reason))) return "rate_limited";
  if (status === 403) return "forbidden";
  return status >= 500 ? "unavailable" : "request_refused";
}

/** Google throttled or failed, or was never reached: the credential itself was not judged. */
function isTransient(error: unknown, status: number | undefined): boolean {
  if (status !== undefined) return status === 429 || status >= 500;
  return (
    error instanceof OutboundBlockedError ||
    error instanceof TypeError ||
    (error instanceof Error && error.name === "TimeoutError")
  );
}

/** `error.errors[0].reason`, kept only when it is a bare identifier. */
export async function reasonOf(res: Response): Promise<string | null> {
  const body = (await res.json().catch(() => null)) as {
    error?: { errors?: Array<{ reason?: unknown }> };
  } | null;
  const reason = body?.error?.errors?.[0]?.reason;
  return typeof reason === "string" && /^[A-Za-z0-9]{1,60}$/.test(reason) ? reason : null;
}

function parseRow(raw: unknown): PerformanceRow {
  const row = raw as Record<string, unknown> | null;
  const key = Array.isArray(row?.keys) ? row.keys[0] : undefined;
  const { clicks, impressions, ctr, position } = row ?? {};
  if (
    typeof key !== "string" ||
    typeof clicks !== "number" ||
    typeof impressions !== "number" ||
    typeof ctr !== "number" ||
    typeof position !== "number"
  ) {
    throw new SearchConsoleError("invalid_response", "Search Console returned an unreadable row");
  }
  return { key, clicks: Math.round(clicks), impressions: Math.round(impressions), ctr, position };
}

export class SearchConsoleClient implements SearchConsoleSource {
  private authorization: Promise<{ authorization: string }> | undefined;

  constructor(
    private readonly serviceAccountJson: string | undefined,
    private readonly deps: SearchConsoleDeps = {},
  ) {}

  private send(url: string, init: RequestInit): Promise<Response> {
    return sendToGoogle(url, init, this.deps);
  }

  private async authorize(): Promise<{ authorization: string }> {
    if (this.deps.authorize) return this.deps.authorize((url, init) => this.send(url, init));
    if (!this.serviceAccountJson?.trim()) {
      throw new SearchConsoleError(
        "not_configured",
        "GOOGLE_SERVICE_ACCOUNT_JSON is not configured",
      );
    }
    try {
      return await googleAuthorizationHeader({
        serviceAccountJson: this.serviceAccountJson,
        scope: SEARCH_CONSOLE_READONLY_SCOPE,
        now: (this.deps.now ?? (() => new Date()))(),
        send: (url, init) => this.send(url, init),
        readFileImpl: this.deps.readFileImpl,
      });
    } catch (error) {
      const status = error instanceof GoogleTokenExchangeError ? error.httpStatus : undefined;
      const message = error instanceof Error ? error.message : "unknown error";
      throw new SearchConsoleError(
        isTransient(error, status) ? "unavailable" : "unauthorized",
        `Search Console authentication failed: ${message}`,
        status,
      );
    }
  }

  async query(input: SearchConsoleQuery): Promise<PerformanceRow[]> {
    this.authorization ??= this.authorize();
    const { authorization } = await this.authorization;
    const rows: PerformanceRow[] = [];
    for (let startRow = 0; startRow < MAX_ROWS_PER_DAY; startRow += ROW_LIMIT) {
      const res = await this.send(
        `${SEARCH_CONSOLE_API}/${encodeURIComponent(input.property)}/searchAnalytics/query`,
        {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({
            startDate: input.startDate,
            endDate: input.endDate,
            dimensions: [input.dimension],
            type: "web",
            dataState: "final",
            rowLimit: ROW_LIMIT,
            startRow,
          }),
          signal: AbortSignal.timeout(60_000),
        },
      );
      if (!res.ok) {
        const reason = await reasonOf(res);
        throw new SearchConsoleError(
          failureOf(res.status, reason),
          `Search Console refused ${input.property}: HTTP ${res.status}${reason ? ` (${reason})` : ""}`,
          res.status,
        );
      }
      const body = (await res.json().catch(() => null)) as { rows?: unknown } | null;
      if (!body || (body.rows !== undefined && !Array.isArray(body.rows))) {
        throw new SearchConsoleError(
          "invalid_response",
          "Search Console returned no readable body",
        );
      }
      const page = (body.rows ?? []) as unknown[];
      if (page.length === 0) break;
      rows.push(...page.map(parseRow));
    }
    return rows;
  }
}

/** The calendar day Search Console is on (America/Los_Angeles). */
export function pacificDate(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

export function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Stores every finalized day in the lookback that is not stored yet, oldest first. */
export async function syncSearchConsolePerformance(input: {
  clientId: string;
  property: string;
  source: SearchConsoleSource;
  store: SearchConsoleStore;
  now: Date;
}): Promise<{ availableDays: number; storedDays: string[] }> {
  const { clientId, property, source, store, now } = input;
  const endDate = pacificDate(now);
  const startDate = shiftDate(endDate, -LOOKBACK_DAYS);
  const totals = await source.query({ property, startDate, endDate, dimension: "date" });
  const complete = await store.completeDays(clientId, property, startDate);
  const storedDays: string[] = [];
  for (const total of [...totals].sort((a, b) => a.key.localeCompare(b.key))) {
    const date = total.key;
    if (!ISO_DATE.test(date)) {
      throw new SearchConsoleError(
        "invalid_response",
        "Search Console returned an unreadable date",
      );
    }
    if (complete.has(date)) continue;
    const day = { property, startDate: date, endDate: date };
    const pages = await source.query({ ...day, dimension: "page" });
    const queries = await source.query({ ...day, dimension: "query" });
    await store.saveDay({ clientId, property, date, total, pages, queries, fetchedAt: now });
    storedDays.push(date);
  }
  return { availableDays: totals.length, storedDays };
}
