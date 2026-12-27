/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - DataForSEO primitive (single client)
 *
 * The one and only DataForSEO client for the whole bot. Extracted verbatim from
 * the SERP Intelligence module so scheduled rank-tracking behavior is preserved
 * byte-for-byte, and reused by the build-time CompetitiveLandscape producer.
 *
 * ZERO tokens: pure HTTP + parsing. No LLM anywhere in this file.
 *
 * Surface:
 *   - getOrganicSerp(...)     raw organic SERP truth (rank, url, domain) for
 *                             CompetitiveLandscape. NEW — organic-only, no
 *                             client/competitor bucketing.
 *   - getRankings(...)        client-vs-competitor view used by scheduled jobs.
 *   - getPageContent(...)     deterministic on-page content metrics.
 *   - getBacklinkProfile(...) backlink summary metrics.
 *   - getDofollowBacklinks(...) a domain's highest-ranked dofollow backlinks, one per site.
 *   - getBacklinksFrom(...)   the links a domain has from named sites.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { SearchMarket } from "@quantum-l9/bot-interop";
import axios from "axios";
import { BudgetExhaustedError } from "../build-intelligence/deepseek-llm.js";
import { getConfig } from "../core/config.js";
import { paidCallsOff } from "../core/paid-calls.js";
import { type LocalListing, readLocalListings } from "./local-results.js";

/** A single organic SERP result, normalized for ranking-truth consumers. */
export interface OrganicSerpItem {
  /** Absolute position across all SERP item types (matches scheduled tracking). */
  rankAbsolute: number;
  /** Position within organic results only. */
  rankGroup: number;
  /** The exact ranking URL as observed. */
  url: string;
  /** Hostname with a leading `www.` stripped (observation-level normalization). */
  domain: string;
  title: string;
  snippet: string;
}

/** Deterministic organic SERP observation set for one query. */
export interface OrganicSerpResult {
  keyword: string;
  locationName: string;
  languageName: string;
  device: "desktop" | "mobile";
  /**
   * SERP capture time as reported by DataForSEO (`result.datetime`), falling
   * back to the provider task time. Sourced from the response — never
   * wall-clock — so identical fixtures yield identical downstream digests.
   */
  observedAt: string;
  serpFeatures: string[];
  items: OrganicSerpItem[];
  /**
   * Buyer-question and related-query evidence observed on the same SERP
   * (people_also_ask element titles; related_searches / people_also_search
   * keywords), in SERP order, de-duplicated per kind. Observed text only:
   * nothing is generated. An empty array means the SERP was read and carried
   * none; `undefined` means the source did not report question evidence at all,
   * which consumers must treat as unavailable, never as observed.
   */
  questions?: SerpQuestionObservation[];
}

export type SerpQuestionKind = "people_also_ask" | "related_search";

export interface SerpQuestionObservation {
  kind: SerpQuestionKind;
  text: string;
}

/**
 * Why DataForSEO refused a request for good. `credential`: the login was
 * refused. `configuration`: the account cannot serve the request until an
 * operator changes it (balance, cost limit, subscription, IP allowlist).
 * `request_refused`: any other permanent refusal of this request.
 */
export type DataForSeoProviderFault = "credential" | "configuration" | "request_refused";

/** What the provider answered, as numbers only. Never a credential or a header. */
export interface DataForSeoFailureDetail {
  /** HTTP status of the provider's response, when it answered with a non-2xx. */
  httpStatus?: number;
  /** Top-level `status_code` of a response body that was not 20000. */
  providerStatus?: number;
  /** Set when the same request cannot succeed if sent again. */
  providerFault?: DataForSeoProviderFault;
}

/**
 * Transport / account / top-level API failure. The provider could not be reached
 * or refused the request — there is no SERP evidence, and none may be inferred.
 * `retryable` is false when the provider's HTTP status or top-level status code
 * names a permanent refusal; `providerFault` then says which kind.
 */
export class DataForSeoUnavailableError extends Error {
  readonly code: string = "DATAFORSEO_UNAVAILABLE";
  readonly httpStatus: number | undefined;
  readonly providerStatus: number | undefined;
  readonly providerFault: DataForSeoProviderFault | undefined;
  constructor(message: string, detail: DataForSeoFailureDetail = {}) {
    super(message);
    this.name = "DataForSeoUnavailableError";
    this.httpStatus = detail.httpStatus;
    this.providerStatus = detail.providerStatus;
    this.providerFault = detail.providerFault;
  }

  /** Whether the same request could succeed if sent again. */
  get retryable(): boolean {
    return this.providerFault === undefined;
  }
}

/**
 * DataForSEO refused the configured login (HTTP 401 or 403, or top-level
 * status 40100). Sending the request again cannot succeed until an operator
 * fixes the credential. The message names the status only, never the login.
 */
export class DataForSeoProviderAuthError extends DataForSeoUnavailableError {
  override readonly code = "DATAFORSEO_PROVIDER_AUTH_FAILED";
  constructor(message: string, detail: Omit<DataForSeoFailureDetail, "providerFault"> = {}) {
    super(message, { ...detail, providerFault: "credential" });
    this.name = "DataForSeoProviderAuthError";
  }
}

/**
 * The request reached DataForSEO but the individual task failed (bad location,
 * quota, provider-side error). Distinct from a task that legitimately returned
 * zero organic results — that is a VALID EMPTY RESULT and returns normally.
 * `status` is the task's `status_code` when the provider reported one.
 */
export class DataForSeoTaskError extends Error {
  readonly code = "DATAFORSEO_TASK_ERROR";
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "DataForSeoTaskError";
    this.status = status;
  }
}

/** The task succeeded but its payload is not usable ranking evidence. */
export class SerpEvidenceInvalidError extends Error {
  readonly code = "SERP_EVIDENCE_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "SerpEvidenceInvalidError";
  }
}

/** One initial attempt plus at most one retry, transient conditions only. */
const MAX_DATAFORSEO_ATTEMPTS = 2;
/** HTTP statuses that indicate a transient provider-side condition. */
const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);
/** Default backoff when no Retry-After is present (~500 ms per the contract). */
const RETRY_DELAY_MS = 500;
/** Retry-After cap: honor the header but never wait more than ~2 seconds. */
const RETRY_AFTER_CAP_MS = 2000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Task finished with a result array after DataForSEO's own page retries.
 * Accepted only when `result` is present; a missing result still fails closed.
 */
const PARTIAL_RESULT_TASK_STATUS = 40106;
/**
 * Billable HTTP calls one organic SERP query may make, shared by the
 * transport retry and the task re-submission. Without a shared budget each
 * task submission re-armed the transport retry (up to six calls per query).
 */
const MAX_SERP_CALLS_PER_QUERY = 3;
/** Backoff before re-submitting a task the search engine failed. */
export const TASK_RETRY_DELAY_MS = 2000;

/**
 * Top-level statuses that report a refused login
 * (https://docs.dataforseo.com/v3/appendix/errors/, retrieved 2026-12-22):
 * 40100 "you are not authorized to access this resource".
 */
const CREDENTIAL_PROVIDER_STATUS = new Set([40100]);
/**
 * Top-level statuses an operator must clear on the account before the same
 * request can succeed: 40104 unverified account, 40200 payment required,
 * 40201 access paused, 40203 cost limit, 40204 subscription not active,
 * 40207 IP not whitelisted, 40208 country blocked, 40210 insufficient funds.
 */
const CONFIGURATION_PROVIDER_STATUS = new Set([
  40104, 40200, 40201, 40203, 40204, 40207, 40208, 40210,
]);
/**
 * 4xxxx statuses that are transient all the same, at top level and on a task
 * alike: 40101 search engine error, 40103 "please try to resubmit the task",
 * 40202 per-minute rate limit, 40209 too many simultaneous queries.
 */
const TRANSIENT_CLIENT_PROVIDER_STATUS = new Set([40101, 40103, 40202, 40209]);
/** 50100 "not implemented": the task or parameter does not exist. */
const PERMANENT_SERVER_PROVIDER_STATUS = new Set([50100]);

/**
 * The permanent fault a `status_code` names, or undefined when the status is
 * not an error, is transient, or is not a number (an unreadable reply is not evidence of
 * a refusal).
 */
export function providerFaultOfStatusCode(
  status: number | undefined,
): DataForSeoProviderFault | undefined {
  if (typeof status !== "number") return undefined;
  if (CREDENTIAL_PROVIDER_STATUS.has(status)) return "credential";
  if (CONFIGURATION_PROVIDER_STATUS.has(status)) return "configuration";
  if (PERMANENT_SERVER_PROVIDER_STATUS.has(status)) return "request_refused";
  if (status >= 40000 && status < 50000 && !TRANSIENT_CLIENT_PROVIDER_STATUS.has(status)) {
    return "request_refused";
  }
  return undefined;
}

/**
 * Whether a failed task is worth submitting again: the one transient/permanent
 * classification above, read for a task's `status_code`. 40106 is permanent on
 * purpose: it is a finished partial result, DataForSEO already retried the
 * pages it could not retrieve and did not charge for them, so another live
 * submission would spend a call for the same outcome. An invalid field or any
 * other permanent status is deterministic and is never retried.
 */
export function isRetryableTaskStatus(status: number | undefined): boolean {
  return (
    typeof status === "number" && status >= 40000 && providerFaultOfStatusCode(status) === undefined
  );
}

/**
 * The permanent fault an HTTP status names, or undefined for a transient one
 * (408, 429, 5xx). 401/403 refuse the login; 402 is the account's balance.
 */
export function providerFaultOfHttpStatus(status: number): DataForSeoProviderFault | undefined {
  if (status === 401 || status === 403) return "credential";
  if (status === 402) return "configuration";
  if (status === 408 || status === 429 || status < 400 || status >= 500) return undefined;
  return "request_refused";
}

function unavailable(message: string, detail: DataForSeoFailureDetail): DataForSeoUnavailableError {
  if (detail.providerFault === "credential") {
    return new DataForSeoProviderAuthError(message, {
      httpStatus: detail.httpStatus,
      providerStatus: detail.providerStatus,
    });
  }
  return new DataForSeoUnavailableError(message, detail);
}

// ─── Price table (campaign 10 build economics) ─────────────────────────────

/**
 * DataForSEO prices for the endpoints SEO-Bot calls, from DataForSEO's
 * official pricing pages, retrieved 2026-12-04. A request whose price cannot
 * be bounded from these rules is unpriced (null): it is refused when the build
 * has a spend ceiling.
 */
export const DATAFORSEO_PRICE_TABLE = {
  version: "dataforseo-pricing-2026-12-04",
  retrieved: "2026-12-04",
  endpoints: {
    "/serp/google/organic/live/advanced": {
      base_usd: 0.002,
      unit: "Live mode, per SERP of up to 10 results; +1 base per further 10 results of depth (rounded up); x5 per search operator used (reserved as 5^n for n operators); +1 base each for calculate_rectangles, load_async_ai_overview, resolve_poisoned_results; +$0.00015 per people_also_ask click",
      source: "https://dataforseo.com/pricing/google-serp/google-organic-serp-api",
    },
    "/serp/google/maps/live/advanced": {
      base_usd: 0.002,
      unit: "Live mode, per SERP of up to 100 results; reserved at +1 base per further 100 results of depth and x5 per search operator, as the organic endpoint is",
      source: "https://dataforseo.com/pricing/google-serp/google-maps-serp-api",
    },
    "/on_page/instant_pages": {
      base_usd: 0.00015,
      unit: "per task (page); load_resources +$0.0003, enable_javascript +$0.00135, enable_browser_rendering $0.0051 total, enable_content_parsing +$0.00015, calculate_keyword_density +$0.00015",
      source: "https://dataforseo.com/pricing/on-page/onpage-api",
    },
    "/backlinks/summary/live": {
      base_usd: 0.024,
      row_usd: 0.000036,
      unit: "per task + $0.000036 per row; a summary task names one target and returns one result row, so it is reserved at one row",
      source: "https://dataforseo.com/pricing/backlinks/backlinks",
    },
    "/backlinks/backlinks/live": {
      base_usd: 0.024,
      row_usd: 0.000036,
      unit: "per task + $0.000036 per row, the same Backlinks API rate; the request's `limit` bounds the rows, and without a limit it is unpriced",
      source: "https://dataforseo.com/pricing/backlinks/backlinks",
    },
  },
} as const;

const ORGANIC_BASE_USD =
  DATAFORSEO_PRICE_TABLE.endpoints["/serp/google/organic/live/advanced"].base_usd;
const PAA_CLICK_USD = 0.00015;
/**
 * The operators DataForSEO lists as billed ×5 (organic live advanced, `keyword`
 * field): allinanchor, allintext, allintitle, allinurl, cache, define,
 * definition, filetype, id, inanchor, info, intext, intitle, inurl, link, site.
 */
const SEARCH_OPERATOR =
  /(?:^|[^a-z])(?:allinanchor|allintext|allintitle|allinurl|cache|define|definition|filetype|id|inanchor|info|intext|intitle|inurl|link|site):/gi;

/**
 * The operator surcharge, as an upper bound. The table bills "x5 base price per
 * operator used"; whether two operators cost 10x or 25x is not stated, so n
 * operators reserve 5^n, which is no less than either reading.
 */
function operatorMultiplier(keyword: string): number {
  return 5 ** (keyword.match(SEARCH_OPERATOR)?.length ?? 0);
}

/**
 * The keyword as DataForSEO reads it: `+` is a space and the rest is
 * percent-decoded. Null when it cannot be decoded, so the call is unpriced.
 */
function decodedKeyword(keyword: string): string | null {
  try {
    return decodeURIComponent(keyword.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

function organicTaskUsd(task: Record<string, unknown>): number | null {
  // Crawling further SERP pages is billed per returned page, which is unknown here.
  if (task.max_crawl_pages !== undefined) return null;
  const depth = typeof task.depth === "number" && task.depth > 0 ? task.depth : 10;
  let multiplier = 1;
  if (typeof task.keyword === "string") {
    const keyword = decodedKeyword(task.keyword);
    if (keyword === null) return null;
    multiplier = operatorMultiplier(keyword);
  }
  let usd = ORGANIC_BASE_USD * Math.ceil(depth / 10);
  for (const flag of [
    "calculate_rectangles",
    "load_async_ai_overview",
    "resolve_poisoned_results",
  ]) {
    if (task[flag] === true) usd += ORGANIC_BASE_USD;
  }
  const clicks = task.people_also_ask_click_depth;
  if (typeof clicks === "number" && clicks > 0) usd += PAA_CLICK_USD * clicks;
  // The surcharge is applied to the whole task, add-ons included: an upper bound.
  return usd * multiplier;
}

/** Up to 100 results are one SERP. An undecodable keyword is unpriced. */
function mapsTaskUsd(task: Record<string, unknown>): number | null {
  const depth = typeof task.depth === "number" && task.depth > 0 ? task.depth : 100;
  const keyword = typeof task.keyword === "string" ? decodedKeyword(task.keyword) : null;
  if (keyword === null) return null;
  const base = DATAFORSEO_PRICE_TABLE.endpoints["/serp/google/maps/live/advanced"].base_usd;
  return base * Math.ceil(depth / 100) * operatorMultiplier(keyword);
}

function instantPageUsd(task: Record<string, unknown>): number {
  if (task.enable_browser_rendering === true) return 0.0051 + extraParsingUsd(task);
  let usd = DATAFORSEO_PRICE_TABLE.endpoints["/on_page/instant_pages"].base_usd;
  if (task.load_resources === true) usd += 0.0003;
  if (task.enable_javascript === true) usd += 0.00135;
  return usd + extraParsingUsd(task);
}

/** One target, one summary object: the task rate plus one row. */
function backlinksSummaryUsd(): number {
  const price = DATAFORSEO_PRICE_TABLE.endpoints["/backlinks/summary/live"];
  return price.base_usd + price.row_usd;
}

/** Priced at its row limit: the most rows the call can return and bill. */
function backlinksTaskUsd(task: Record<string, unknown>): number | null {
  if (typeof task.limit !== "number" || !(task.limit > 0)) return null;
  const price = DATAFORSEO_PRICE_TABLE.endpoints["/backlinks/backlinks/live"];
  return price.base_usd + price.row_usd * task.limit;
}

function extraParsingUsd(task: Record<string, unknown>): number {
  return (
    (task.enable_content_parsing === true ? 0.00015 : 0) +
    (task.calculate_keyword_density === true ? 0.00015 : 0)
  );
}

/**
 * Upper-bound price of one HTTP request, from the price table; null when the
 * endpoint or a parameter in it has no price that can be bounded in advance.
 */
export function estimateDataForSeoCostUsd(endpoint: string, tasks: unknown[]): number | null {
  let total = 0;
  for (const raw of tasks) {
    if (!raw || typeof raw !== "object") return null;
    const task = raw as Record<string, unknown>;
    let usd: number | null;
    if (endpoint === "/serp/google/organic/live/advanced") usd = organicTaskUsd(task);
    else if (endpoint === "/serp/google/maps/live/advanced") usd = mapsTaskUsd(task);
    else if (endpoint === "/on_page/instant_pages") usd = instantPageUsd(task);
    else if (endpoint === "/backlinks/summary/live") usd = backlinksSummaryUsd();
    else if (endpoint === "/backlinks/backlinks/live") usd = backlinksTaskUsd(task);
    else usd = null;
    if (usd === null) return null;
    total += usd;
  }
  return Math.round(total * 1e9) / 1e9;
}

/**
 * Spend accounting for one client's build. `reserve` runs before every HTTP
 * call, retries included, and throws to refuse it; `settle` records the
 * provider-reported cost of a call that returned one.
 */
export interface DataForSeoSpendGate {
  reserve(endpoint: string, estimatedUsd: number | null): Promise<string>;
  settle(reservationId: string, reportedUsd: number): void;
}

/** Per-attempt telemetry; never contains credentials or auth headers. */
export interface DataForSeoAttemptRecord {
  endpoint: string;
  attempt: number;
  status: string;
  retry: boolean;
}

/** Shape of one SERP / on-page result item from the DataForSEO task payload. */
interface DataForSeoSerpItem {
  type?: string;
  url?: string;
  rank_group?: number;
  rank_absolute?: number;
  title?: string;
  description?: string;
  /** people_also_ask: element objects; related_searches / people_also_search: keyword strings. */
  items?: unknown[] | null;
  meta?: {
    content?: { plain_text_word_count?: number };
    htags?: { h1?: unknown[]; h2?: unknown[]; h3?: unknown[] };
    images_count?: number;
    internal_links_count?: number;
    external_links_count?: number;
  };
}

interface DataForSeoTaskResult {
  items?: DataForSeoSerpItem[];
  item_types?: string[];
  datetime?: string;
  backlinks?: number;
  referring_domains?: number;
  rank?: number;
}

interface DataForSeoTaskContainer {
  status_code?: number;
  status_message?: string;
  time?: string;
  result?: DataForSeoTaskResult[];
}

interface DataForSeoResponse {
  /** Total cost of the request in USD, as DataForSEO reports it. */
  cost?: number;
  status_code?: number;
  status_message?: string;
  tasks?: DataForSeoTaskContainer[];
}

export function retryAfterDelayMs(error: unknown): number {
  if (!axios.isAxiosError(error)) return RETRY_DELAY_MS;
  const header = error.response?.headers?.["retry-after"];
  const seconds = typeof header === "string" ? Number(header) : Number.NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return RETRY_DELAY_MS;
  return Math.min(Math.round(seconds * 1000), RETRY_AFTER_CAP_MS);
}

export function failureClass(error: unknown): string {
  if (axios.isAxiosError(error)) {
    if (error.response) return `HTTP ${error.response.status}`;
    if (error.code === "ECONNABORTED") return "timeout";
    return error.code ?? "network";
  }
  return error instanceof Error ? error.name : "unknown";
}

/** Transient transport/provider failures only; deterministic failures never. */
export function isRetryableTransportFailure(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  if (error.response) return RETRYABLE_HTTP_STATUS.has(error.response.status);
  // No response: connection reset / establishment failure / bounded timeout.
  return true;
}

export class DataForSeoClient {
  private readonly baseUrl = "https://api.dataforseo.com/v3";
  private readonly auth: string;
  private readonly timeoutMs: number;
  private readonly attemptLog: DataForSeoAttemptRecord[] = [];

  constructor(
    private readonly pause: (ms: number) => Promise<void> = sleep,
    private readonly spend?: DataForSeoSpendGate,
  ) {
    const config = getConfig();
    this.auth = Buffer.from(`${config.DATAFORSEO_LOGIN}:${config.DATAFORSEO_PASSWORD}`).toString(
      "base64",
    );
    this.timeoutMs = config.DATAFORSEO_TIMEOUT_MS;
  }

  /** Total provider attempts across all calls — DataForSEO requests are billable. */
  get providerAttempts(): number {
    return this.attemptLog.length;
  }

  /** Per-attempt telemetry (endpoint, attempt, status class, retry flag). */
  getProviderAttemptLog(): readonly DataForSeoAttemptRecord[] {
    return this.attemptLog;
  }

  private async requestOnce(endpoint: string, data: unknown[]): Promise<DataForSeoResponse> {
    // Deliberately unguarded: the raw axios error must reach the retry loop
    // unchanged so it can classify the failure. The previous `try { ... } catch
    // (error) { throw error; }` wrapper did exactly nothing but say so
    // (typescript:S2737); the comment now carries that intent instead.
    const response: { data: DataForSeoResponse } = await axios.post(
      `${this.baseUrl}${endpoint}`,
      data,
      {
        headers: {
          Authorization: `Basic ${this.auth}`,
          "Content-Type": "application/json",
        },
        // The live SERP endpoint (google/organic/live/advanced) routinely
        // needs longer than 30s under load — golden runs #35/#36 timed out
        // consecutively at exactly 30s. DATAFORSEO_TIMEOUT_MS is validated by
        // the config schema (positive integer, 90s default), so an invalid
        // deployment value fails at startup instead of reaching axios as NaN.
        timeout: this.timeoutMs,
      },
    );

    if (response.data?.status_code !== 20000) {
      const providerStatus =
        typeof response.data?.status_code === "number" ? response.data.status_code : undefined;
      throw unavailable(
        `DataForSEO error: ${response.data?.status_message ?? "unknown"} (status ${response.data?.status_code ?? "unknown"})`,
        { providerStatus, providerFault: providerFaultOfStatusCode(providerStatus) },
      );
    }

    return response.data;
  }

  /**
   * Every HTTP call, retries included, is reserved at its price-table estimate
   * before it is sent; a refusal propagates as is and nothing is dispatched. A
   * client built without a ledger (a manual script) still obeys the off switch.
   */
  private async reserveCall(endpoint: string, data: unknown[]): Promise<string | undefined> {
    if (paidCallsOff()) {
      throw new BudgetExhaustedError(
        "Paid provider calls are off (DAILY_SPEND_CAP=0): builds and paid jobs are refused until it is changed; not dispatched",
      );
    }
    return this.spend?.reserve(endpoint, estimateDataForSeoCostUsd(endpoint, data));
  }

  /** Reconcile a reserved call to the cost the response reports, when it reports one. */
  private settleCall(reservation: string | undefined, result: DataForSeoResponse): void {
    if (reservation !== undefined && typeof result.cost === "number") {
      this.spend?.settle(reservation, result.cost);
    }
  }

  /**
   * `budget.remaining` is the number of HTTP calls the caller may still spend;
   * each call here consumes one, and a transport retry is taken only while the
   * budget allows it. Callers that pass no budget get MAX_DATAFORSEO_ATTEMPTS.
   */
  private async request(
    endpoint: string,
    data: unknown[],
    budget: { remaining: number } = { remaining: MAX_DATAFORSEO_ATTEMPTS },
  ): Promise<DataForSeoResponse> {
    for (let attempt = 1; attempt <= MAX_DATAFORSEO_ATTEMPTS && budget.remaining > 0; attempt++) {
      budget.remaining--;
      const reservation = await this.reserveCall(endpoint, data);
      try {
        const result = await this.requestOnce(endpoint, data);
        this.attemptLog.push({ endpoint, attempt, status: "ok", retry: false });
        this.settleCall(reservation, result);
        return result;
      } catch (error) {
        // Provider/task-level errors (the 20000-status guard above) are
        // deterministic: classify and fail without retrying.
        if (error instanceof DataForSeoUnavailableError) {
          this.attemptLog.push({ endpoint, attempt, status: "provider", retry: false });
          throw error;
        }
        const status = failureClass(error);
        const retry =
          attempt < MAX_DATAFORSEO_ATTEMPTS &&
          budget.remaining > 0 &&
          isRetryableTransportFailure(error);
        this.attemptLog.push({ endpoint, attempt, status, retry });
        if (!retry) {
          // Transport-class failures become DATAFORSEO_UNAVAILABLE; task-level
          // and evidence errors keep their distinct classes (unchanged from
          // before this retry was added).
          if (axios.isAxiosError(error)) {
            // Timeouts and connection failures carry no response and stay
            // transient; an HTTP status is classified by what it means.
            const httpStatus = error.response?.status;
            throw unavailable(`DataForSEO request to ${endpoint} failed: ${error.message}`, {
              httpStatus,
              providerFault:
                httpStatus === undefined ? undefined : providerFaultOfHttpStatus(httpStatus),
            });
          }
          throw error;
        }
        await this.pause(retryAfterDelayMs(error));
      }
    }
    throw new DataForSeoUnavailableError(`DataForSEO request to ${endpoint} exhausted retries`);
  }

  /**
   * Submit one live organic SERP task. Task-level errors (e.g. invalid
   * location_name) return `result: null` under a top-level 20000; they fail
   * instead of silently producing zero organic items, because a real provider
   * error must not masquerade as "no results". Status 40106 is the exception
   * that still carries evidence: when its `result` array is present, the
   * organic items are parsed on the same path as status 20000 and the attempt
   * is recorded as partial. A 40106 task with no result array fails closed
   * and is not re-submitted. A transient task error
   * (isRetryableTaskStatus) is re-submitted with a short backoff, and still
   * fails closed when it persists. Transport retries and re-submissions draw
   * on one MAX_SERP_CALLS_PER_QUERY budget, so a query never makes more than
   * that many billable calls. The query is named in every task error so a
   * failing portfolio query is diagnosable.
   */
  private async organicSerpTask(
    keyword: string,
    task: Record<string, unknown>,
  ): Promise<DataForSeoTaskContainer | undefined> {
    const endpoint = "/serp/google/organic/live/advanced";
    const budget = { remaining: MAX_SERP_CALLS_PER_QUERY };
    for (let attempt = 1; ; attempt++) {
      const result = await this.request(endpoint, [task], budget);
      const container = result.tasks?.[0];
      const status = container?.status_code;
      if (status === undefined || status === 20000) return container;
      if (status === PARTIAL_RESULT_TASK_STATUS && Array.isArray(container?.result)) {
        // The HTTP call succeeded. Record the partial outcome, then parse the
        // returned items on the same path as a completed task. Do not retry:
        // DataForSEO already retried the pages that are missing.
        const last = this.attemptLog.at(-1);
        if (last) {
          last.status = `task ${status} partial`;
          last.retry = false;
        }
        return container;
      }
      const retry = isRetryableTaskStatus(status) && budget.remaining > 0;
      // The HTTP call itself succeeded; record the task outcome on its entry.
      const last = this.attemptLog.at(-1);
      if (last) {
        last.status = `task ${status}`;
        last.retry = retry;
      }
      if (!retry) {
        const attempts = attempt > 1 ? `, after ${attempt} attempts` : "";
        throw new DataForSeoTaskError(
          `DataForSEO task error for "${keyword}": ${container?.status_message ?? "unknown"} (status ${status}${attempts})`,
          status,
        );
      }
      await this.pause(TASK_RETRY_DELAY_MS);
    }
  }

  /**
   * Raw organic SERP truth for a single query. Organic items only; non-organic
   * SERP features (ads, PAA, local pack, …) are excluded from ranking authority
   * but their type labels are surfaced in `serpFeatures`.
   */
  async getOrganicSerp(params: {
    keyword: string;
    locationName?: string;
    languageName?: string;
    device?: "desktop" | "mobile";
    depth?: number;
  }): Promise<OrganicSerpResult> {
    const locationName = params.locationName ?? "United States";
    const languageName = params.languageName ?? "English";
    const device = params.device ?? "desktop";
    const taskContainer = await this.organicSerpTask(params.keyword, {
      keyword: params.keyword,
      location_name: locationName,
      language_name: languageName,
      device,
      depth: params.depth ?? 20,
    });
    if (!Array.isArray(taskContainer?.result) || taskContainer.result.length === 0) {
      throw new DataForSeoTaskError(
        `DataForSEO task error for "${params.keyword}": ${taskContainer?.status_message ?? "no result returned"} (status ${taskContainer?.status_code ?? "unknown"})`,
        taskContainer?.status_code,
      );
    }
    const task = taskContainer.result[0];
    // A task that ran and found nothing returns `items: []` (or a null items
    // field) — that is a VALID EMPTY RESULT, not a provider failure. Anything
    // else in the items position is a malformed payload and fails closed.
    const rawItems = task?.items ?? [];
    if (!Array.isArray(rawItems)) {
      throw new SerpEvidenceInvalidError(
        `DataForSEO returned a malformed items payload for "${params.keyword}" (${typeof task?.items})`,
      );
    }
    const serpFeatures: string[] = Array.isArray(task?.item_types) ? task.item_types : [];
    const observedAt = normalizeSerpDatetime(task?.datetime) ?? taskContainer.time ?? "";

    const items: OrganicSerpItem[] = [];
    for (const item of rawItems) {
      if (!item || typeof item !== "object") {
        throw new SerpEvidenceInvalidError(
          `DataForSEO returned a malformed SERP item for "${params.keyword}"`,
        );
      }
      if (item.type !== "organic") continue;
      if (typeof item.url !== "string") {
        throw new SerpEvidenceInvalidError(
          `DataForSEO organic item for "${params.keyword}" is missing a URL`,
        );
      }
      const rank = item.rank_group ?? item.rank_absolute;
      if (typeof rank !== "number" || !Number.isFinite(rank) || rank < 1) {
        throw new SerpEvidenceInvalidError(
          `DataForSEO organic item for "${params.keyword}" has no usable rank (${String(rank)})`,
        );
      }
      let domain: string;
      try {
        domain = new URL(item.url).hostname.replace("www.", "");
      } catch {
        throw new SerpEvidenceInvalidError(
          `DataForSEO organic item for "${params.keyword}" has an unparseable URL: ${item.url}`,
        );
      }
      items.push({
        rankAbsolute: item.rank_absolute ?? rank,
        rankGroup: rank,
        url: item.url,
        domain,
        title: item.title || "",
        snippet: item.description || "",
      });
    }

    return {
      keyword: params.keyword,
      locationName,
      languageName,
      device,
      observedAt,
      serpFeatures,
      items,
      questions: extractSerpQuestions(rawItems),
    };
  }

  /**
   * The client's position and its competitors for one query. `position: null`
   * means the SERP was read and the domain is not on it. A failed task throws,
   * and so does a partial one (40106) that does not show the domain: the pages it
   * is missing could. The market is required: a position without the place it was
   * read in cannot be compared with anything. A domain listed more than once has
   * the position and page of its best listing.
   *
   * `localPack` is the pack of businesses on the same page, already paid for: an
   * empty list when Google showed none, null when it was not observed.
   */
  async getRankings(
    keyword: string,
    domain: string,
    market: SearchMarket,
  ): Promise<{
    market: SearchMarket;
    position: number | null;
    url: string | null;
    serpFeatures: string[];
    localPack: LocalListing[] | null;
    competitors: Array<{
      domain: string;
      position: number;
      url: string;
      title: string;
      snippet: string;
    }>;
  }> {
    const { serp, partial, taskError } = await this.marketSerp(
      "/serp/google/organic/live/advanced",
      keyword,
      market,
    );
    const items = serp.items || [];
    const serpFeatures = serp.item_types || [];

    let position: number | null = null;
    let url: string | null = null;
    const competitors: Array<{
      domain: string;
      position: number;
      url: string;
      title: string;
      snippet: string;
    }> = [];

    for (const item of items) {
      if (item.type !== "organic") continue;

      const itemUrl = item.url;
      const itemRank = item.rank_absolute;
      if (typeof itemUrl !== "string" || typeof itemRank !== "number") continue;

      const itemDomain = new URL(itemUrl).hostname.replace("www.", "");

      if (itemDomain === domain.replace("www.", "")) {
        if (position === null || itemRank < position) {
          position = itemRank;
          url = itemUrl;
        }
      } else {
        competitors.push({
          domain: itemDomain,
          position: itemRank,
          url: itemUrl,
          title: item.title || "",
          snippet: item.description || "",
        });
      }
    }

    if (partial && position === null) throw taskError();
    const pack = readLocalListings(items, "local_pack", serpFeatures);
    // A partial page that shows no pack may be missing the part that had it.
    const localPack = partial && pack?.length === 0 ? null : pack;
    return { market, position, url, serpFeatures, localPack, competitors };
  }

  /**
   * The businesses Google Maps lists for one query in one market, best first: a
   * separate paid search, not the pack of the organic page. Null when the answer
   * is partial or a listing of it cannot be read.
   */
  async getMapsListings(keyword: string, market: SearchMarket): Promise<LocalListing[] | null> {
    const { serp, partial } = await this.marketSerp(
      "/serp/google/maps/live/advanced",
      keyword,
      market,
    );
    return partial ? null : readLocalListings(serp.items ?? [], "maps_search");
  }

  /** One paid search of one market. A failed task throws; it is never "nothing found". */
  private async marketSerp(
    endpoint: string,
    keyword: string,
    market: SearchMarket,
  ): Promise<{
    serp: DataForSeoTaskResult;
    partial: boolean;
    taskError: () => DataForSeoTaskError;
  }> {
    const result = await this.request(endpoint, [
      {
        keyword,
        location_name: market.location_name,
        language_name: market.language_name,
        device: market.device,
        depth: 20,
      },
    ]);
    const task = result.tasks?.[0];
    const status = task?.status_code;
    const partial = status === PARTIAL_RESULT_TASK_STATUS;
    const taskError = () =>
      new DataForSeoTaskError(
        `DataForSEO task error for the ranking of "${keyword}": ${task?.status_message ?? "no result returned"} (status ${status ?? "unknown"})`,
        status,
      );
    const readable = status === undefined || status === 20000 || partial;
    const serp = readable ? task?.result?.[0] : undefined;
    if (!serp) throw taskError();
    return { serp, partial, taskError };
  }

  /**
   * A domain's backlink totals. A failed task throws; it is never "no backlinks".
   * `observed` is false when the task succeeded but its row carries no
   * `referring_domains` figure: the zeros are then unknown, not measured, and a
   * caller must not read them as zero.
   */
  async getBacklinkProfile(domain: string): Promise<{
    observed: boolean;
    totalBacklinks: number;
    referringDomains: number;
    domainRating: number;
  }> {
    const result = await this.request("/backlinks/summary/live", [
      {
        target: domain,
        internal_list_limit: 0,
      },
    ]);

    const task = result.tasks?.[0];
    if (task?.status_code !== undefined && task.status_code !== 20000) {
      throw new DataForSeoTaskError(
        `DataForSEO task error for the backlink summary of "${domain}": ${task.status_message ?? "unknown"} (status ${task.status_code})`,
        task.status_code,
      );
    }
    const data = task?.result?.[0] ?? {};
    return {
      observed: typeof data.referring_domains === "number",
      totalBacklinks: data.backlinks || 0,
      referringDomains: data.referring_domains || 0,
      domainRating: data.rank || 0,
    };
  }

  /**
   * A domain's dofollow backlinks, highest rank first and one per referring site, as the
   * provider returned them. A failed task throws; it is never "no backlinks". One paid
   * attempt, never retried.
   *
   * Ranks are asked for on the 0-100 scale: the provider's default is 0-1000
   * (docs.dataforseo.com/v3/backlinks/backlinks/live, `rank_scale`, read 2026-12-25).
   * Whether a filter reads the chosen scale is not stated there, so the caller applies
   * its floor to the rows instead.
   */
  getDofollowBacklinks(params: {
    domain: string;
    limit: number;
  }): Promise<Array<Record<string, unknown>>> {
    return this.backlinks(params.domain, params.limit, ["dofollow", "=", true]);
  }

  /**
   * The links a domain has from the named sites, one per site, nofollow ones included:
   * a site that already links is no prospect, whatever attribute its link carries.
   */
  async getBacklinksFrom(params: {
    domain: string;
    fromDomains: readonly string[];
  }): Promise<Array<Record<string, unknown>>> {
    if (params.fromDomains.length === 0) return [];
    // The provider names a site as its page does, with or without `www.`.
    const names = params.fromDomains.flatMap((domain) => [domain, `www.${domain}`]);
    return this.backlinks(params.domain, names.length, ["domain_from", "in", names]);
  }

  private async backlinks(
    domain: string,
    limit: number,
    filter: unknown[],
  ): Promise<Array<Record<string, unknown>>> {
    const result = await this.request(
      "/backlinks/backlinks/live",
      [
        {
          target: domain,
          mode: "one_per_domain",
          rank_scale: "one_hundred",
          limit,
          order_by: ["rank,desc"],
          filters: filter,
        },
      ],
      { remaining: 1 },
    );
    const task = result.tasks?.[0];
    if (task?.status_code !== undefined && task.status_code !== 20000) {
      throw new DataForSeoTaskError(
        `DataForSEO task error for backlinks of "${domain}": ${task.status_message ?? "unknown"} (status ${task.status_code})`,
        task.status_code,
      );
    }
    return (task?.result?.[0]?.items ?? []) as unknown as Array<Record<string, unknown>>;
  }

  async getPageContent(url: string): Promise<{
    wordCount: number;
    headings: number;
    images: number;
    internalLinks: number;
    externalLinks: number;
  }> {
    const result = await this.request("/on_page/instant_pages", [
      {
        url,
        load_resources: false,
      },
    ]);

    const page = result.tasks?.[0]?.result?.[0]?.items?.[0] || {};
    return {
      wordCount: page.meta?.content?.plain_text_word_count || 0,
      headings:
        (page.meta?.htags?.h1?.length || 0) +
        (page.meta?.htags?.h2?.length || 0) +
        (page.meta?.htags?.h3?.length || 0),
      images: page.meta?.images_count || 0,
      internalLinks: page.meta?.internal_links_count || 0,
      externalLinks: page.meta?.external_links_count || 0,
    };
  }
}

/**
 * Normalize DataForSEO's `datetime` (`YYYY-MM-DD HH:MM:SS +00:00`) to an ISO
 * 8601 string. Returns undefined for an absent/unparseable value so the caller
 * can fall back deterministically.
 */
export function normalizeSerpDatetime(datetime: unknown): string | undefined {
  if (typeof datetime !== "string" || !datetime.trim()) return undefined;
  const parsed = new Date(datetime.replace(" ", "T").replace(" ", ""));
  return Number.isNaN(parsed.getTime()) ? datetime : parsed.toISOString();
}

const MAX_QUESTIONS_PER_KIND = 20;

function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > 0 && text.length <= 300 ? text : null;
}

/** Texts a non-organic element carries, by its documented shape (DataForSEO v3 organic/live/advanced). */
function elementTexts(
  item: DataForSeoSerpItem,
): { kind: SerpQuestionKind; texts: string[] } | null {
  const children = Array.isArray(item.items) ? item.items : [];
  if (item.type === "people_also_ask") {
    const texts = children.map((child) =>
      child && typeof child === "object" ? cleanText((child as { title?: unknown }).title) : null,
    );
    return { kind: "people_also_ask", texts: texts.filter((t): t is string => t !== null) };
  }
  if (item.type === "related_searches" || item.type === "people_also_search") {
    const texts = children.map(cleanText).filter((t): t is string => t !== null);
    return { kind: "related_search", texts };
  }
  return null;
}

/**
 * Observed question and related-query texts from one SERP, in SERP order,
 * de-duplicated (case-insensitively) per kind and capped per kind. Malformed
 * entries are skipped, never repaired: these items carry no ranking authority.
 */
export function extractSerpQuestions(rawItems: unknown[]): SerpQuestionObservation[] {
  const out: SerpQuestionObservation[] = [];
  const seen = new Set<string>();
  const counts: Record<SerpQuestionKind, number> = { people_also_ask: 0, related_search: 0 };
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const element = elementTexts(raw as DataForSeoSerpItem);
    if (!element) continue;
    for (const text of element.texts) {
      const key = `${element.kind}:${text.toLowerCase()}`;
      if (seen.has(key) || counts[element.kind] >= MAX_QUESTIONS_PER_KIND) continue;
      seen.add(key);
      counts[element.kind] += 1;
      out.push({ kind: element.kind, text });
    }
  }
  return out;
}
