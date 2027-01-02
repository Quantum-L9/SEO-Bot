/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The three vitals providers. Each returns readings in one shape and never
 * throws: a provider that fails is a `failed` reading, one that answers with
 * nothing is `no_data`, and neither carries a value.
 */

import axios from "axios";
import { WEB_VITALS_EVENT } from "../../contracts/posthog_events.js";
import { getConfig } from "../../core/config.js";
import { createModuleLogger } from "../../core/logger.js";
import { safeErrorMessage } from "../../core/redact.js";
import {
  type AnalyticsScope,
  hostFilter,
  queryUrl,
} from "../behavior-intelligence/analytics-scope.js";
import {
  NO_VALUES,
  VITAL_METRICS,
  type VitalCause,
  type VitalMetric,
  type VitalsDevice,
  type VitalsReading,
  type VitalsScope,
  type VitalValues,
  vitalNumber,
} from "./assessment.js";
import { pageUrl } from "./vitals-routes.js";

const logger = createModuleLogger("web-vitals");

const httpStatus = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

/** A failure as a fixed code, so no provider text or URL reaches the database. */
function failureCode(error: unknown): string {
  const status = httpStatus(error);
  if (status !== undefined) return `http_${status}`;
  const { code } = (error ?? {}) as { code?: unknown };
  return code === "ECONNABORTED" || code === "ETIMEDOUT" ? "timeout" : "unreachable";
}

const withoutValues = (
  reading: Pick<VitalsReading, "source" | "scope" | "url" | "device" | "percentile">,
  status: "no_data" | "failed",
  statusReason: string,
): VitalsReading => ({
  ...reading,
  status,
  statusReason,
  values: NO_VALUES,
  tbt: null,
  windowStart: null,
  windowEnd: null,
});

const anyValue = (values: VitalValues): boolean =>
  VITAL_METRICS.some((metric) => values[metric] !== null);

// ─── PageSpeed Insights: one lab run ─────────────────────────────────────────

export async function readPageSpeed(
  url: string,
  device: "mobile" | "desktop",
): Promise<VitalsReading> {
  return (await readPageSpeedWithField(url, new URL(url).origin, device)).lab;
}

/** PageSpeed's names for the Chrome UX Report's metrics, and what one unit of ours is in theirs. */
const FIELD_METRICS = {
  lcp: ["LARGEST_CONTENTFUL_PAINT_MS", 1],
  inp: ["INTERACTION_TO_NEXT_PAINT", 1],
  // An integer: 10 is 0.1 (the limits in the answer's own distributions are 10 and 25).
  cls: ["CUMULATIVE_LAYOUT_SHIFT_SCORE", 100],
  fcp: ["FIRST_CONTENTFUL_PAINT_MS", 1],
  ttfb: ["EXPERIMENTAL_TIME_TO_FIRST_BYTE", 1],
} as const;

/**
 * The Chrome UX Report's numbers as PageSpeed's answer carries them: the same 28 days at the
 * same percentile (developers.google.com/speed/docs/insights/v5/about, read 2027-01-02). The
 * answer does not say which days, so no window is stated and the reading is of no release.
 */
function fieldReading(
  experience: unknown,
  scope: VitalsScope,
  url: string,
  device: "mobile" | "desktop",
): VitalsReading {
  const subject = { source: "crux", scope, url, device, percentile: 75 } as const;
  const { metrics, origin_fallback: ofTheOrigin } = (experience ?? {}) as {
    metrics?: Record<string, { percentile?: unknown }>;
    origin_fallback?: unknown;
  };
  const p75 = (name: keyof typeof FIELD_METRICS): number | null => {
    const [key, unit] = FIELD_METRICS[name];
    const value = vitalNumber(metrics?.[key]?.percentile);
    return value === null ? null : value / unit;
  };
  const values: VitalValues = {
    lcp: p75("lcp"),
    inp: p75("inp"),
    cls: p75("cls"),
    fcp: p75("fcp"),
    ttfb: p75("ttfb"),
  };
  // Without enough visits to a page Google answers with the whole site's numbers instead.
  if ((scope === "page" && ofTheOrigin === true) || !anyValue(values))
    return withoutValues(subject, "no_data", "too_few_visits");
  return { ...subject, status: "measured", values, tbt: null, windowStart: null, windowEnd: null };
}

/** One PageSpeed call: its lab run, and the real visits its answer carries for page and site. */
export async function readPageSpeedWithField(
  url: string,
  origin: string,
  device: "mobile" | "desktop",
): Promise<{ lab: VitalsReading; field: VitalsReading[] }> {
  const subject = { source: "psi", scope: "page", url, device, percentile: null } as const;
  let field: VitalsReading[] = [];
  const lab = (reading: VitalsReading) => ({ lab: reading, field });
  try {
    const response = await axios.get("https://www.googleapis.com/pagespeedonline/v5/runPagespeed", {
      params: { url, strategy: device, category: "performance" },
      // The key travels in a header, not the query string, so it is not part of
      // the request URL an HTTP client error carries into logs.
      headers: { "X-Goog-Api-Key": getConfig().PAGESPEED_API_KEY },
      timeout: 90_000,
    });
    field = [
      fieldReading(response.data?.loadingExperience, "page", url, device),
      fieldReading(response.data?.originLoadingExperience, "origin", origin, device),
    ];
    const result = response.data?.lighthouseResult;
    // Lighthouse reports a page it could not load inside a 200.
    if (result?.runtimeError?.code && result.runtimeError.code !== "NO_ERROR")
      return lab(withoutValues(subject, "failed", "page_not_loaded"));
    const audit = (id: string) => vitalNumber(result?.audits?.[id]?.numericValue);
    const values: VitalValues = {
      lcp: audit("largest-contentful-paint"),
      // A lab run has nobody clicking. Its responsiveness number is TBT.
      inp: null,
      cls: audit("cumulative-layout-shift"),
      fcp: audit("first-contentful-paint"),
      ttfb: audit("server-response-time"),
    };
    if (!anyValue(values)) return lab(withoutValues(subject, "failed", "no_metrics_in_answer"));
    return lab({
      ...subject,
      status: "measured",
      values,
      tbt: audit("total-blocking-time"),
      windowStart: null,
      windowEnd: null,
    });
  } catch (error: unknown) {
    logger.error({ url, device, error: safeErrorMessage(error) }, "PSI fetch failed");
    return lab(withoutValues(subject, "failed", failureCode(error)));
  }
}

// ─── Chrome UX Report: 28 days of real Chrome visits ─────────────────────────

const FORM_FACTOR = { mobile: "PHONE", desktop: "DESKTOP" } as const;

function cruxDate(value: unknown, endOfDay: boolean): Date | null {
  const { year, month, day } = (value ?? {}) as Record<string, unknown>;
  if (![year, month, day].every(Number.isInteger)) return null;
  const at = Date.UTC(year as number, (month as number) - 1, (day as number) + (endOfDay ? 1 : 0));
  return Number.isNaN(at) ? null : new Date(at);
}

/** Google refused the key itself: PageSpeed's answer can still carry these numbers. */
export const cruxRefused = ({ status, statusReason }: VitalsReading): boolean =>
  status === "failed" && (statusReason === "http_401" || statusReason === "http_403");

export async function readCrux(
  subjectOf: { readonly scope: VitalsScope; readonly url: string },
  device: "mobile" | "desktop",
): Promise<VitalsReading> {
  const { scope, url } = subjectOf;
  const subject = { source: "crux", scope, url, device, percentile: 75 } as const;
  try {
    const response = await axios.post(
      "https://chromeuxreport.googleapis.com/v1/records:queryRecord",
      {
        ...(scope === "origin" ? { origin: url } : { url }),
        formFactor: FORM_FACTOR[device],
        metrics: [
          "largest_contentful_paint",
          "interaction_to_next_paint",
          "cumulative_layout_shift",
          "first_contentful_paint",
          "experimental_time_to_first_byte",
        ],
      },
      { headers: { "X-Goog-Api-Key": getConfig().PAGESPEED_API_KEY }, timeout: 30_000 },
    );
    const record = response.data?.record;
    if (!record?.metrics) return withoutValues(subject, "failed", "no_metrics_in_answer");
    const p75 = (name: string) => vitalNumber(record.metrics[name]?.percentiles?.p75);
    const values: VitalValues = {
      lcp: p75("largest_contentful_paint"),
      inp: p75("interaction_to_next_paint"),
      // An unscaled fraction (e.g. 0.12), the same unit as every other source.
      cls: p75("cumulative_layout_shift"),
      fcp: p75("first_contentful_paint"),
      ttfb: p75("experimental_time_to_first_byte"),
    };
    if (!anyValue(values)) return withoutValues(subject, "no_data", "too_few_visits");
    return {
      ...subject,
      status: "measured",
      values,
      tbt: null,
      windowStart: cruxDate(record.collectionPeriod?.firstDate, false),
      windowEnd: cruxDate(record.collectionPeriod?.lastDate, true),
    };
  } catch (error: unknown) {
    // CrUX answers 404 for a page or origin without enough visits.
    if (httpStatus(error) === 404) return withoutValues(subject, "no_data", "too_few_visits");
    logger.error({ url, scope, error: safeErrorMessage(error) }, "CrUX fetch failed");
    return withoutValues(subject, "failed", failureCode(error));
  }
}

// ─── Real visits, from the site's own web_vitals events in PostHog ───────────

export const RUM_WINDOW_DAYS = 7;
/** Below this many page loads a 75th percentile is one or two visitors. */
export const RUM_MIN_SAMPLES = 20;
export const RUM_MAX_PAGES = 25;

/** `*` stands for the whole site in the query's page column. */
const WHOLE_SITE = "*";

/**
 * One row per page and device and metric. A page load may report a metric more
 * than once with the same `metric_id` and only its last value counts, so loads
 * are reduced to that first. arrayJoin counts each load for its page and for the
 * whole site. The value is under the metric's own name; the event contract says so.
 */
function rumQuery(hostSql: string): string {
  const name = "upper(toString(properties.metric_name))";
  const value = VITAL_METRICS.map(
    (metric) => `${name} = '${metric.toUpperCase()}', toFloat(properties.${metric})`,
  ).join(", ");
  return `
    SELECT page, device, metric, quantileExact(0.75)(value) AS p75, count() AS loads,
           topKIf(1)(element, value > good_limit AND element != '') AS elements,
           topKIf(1)(resource, value > good_limit AND resource != '') AS resources,
           topKIf(1)(slowest, value > good_limit AND slowest != '') AS slowest_parts
    FROM (
      SELECT arrayJoin([path, '${WHOLE_SITE}']) AS page, device, metric, value, element, resource, slowest,
             multiIf(metric = 'LCP', 2500, metric = 'INP', 200, metric = 'CLS', 0.1, metric = 'FCP', 1800, 800) AS good_limit
      FROM (
        SELECT coalesce(nullIf(toString(properties.metric_id), ''), toString(uuid)) AS load_id,
               ${name} AS metric,
               argMax(replaceRegexpOne(toString(properties.$pathname), '(.)/+$', '\\\\1'), timestamp) AS path,
               argMax(lower(toString(properties.$device_type)), timestamp) AS device,
               argMax(multiIf(${value}, null), timestamp) AS value,
               argMax(coalesce(toString(properties.element), ''), timestamp) AS element,
               argMax(coalesce(toString(properties.resource), ''), timestamp) AS resource,
               argMax(coalesce(toString(properties.slowest_part), ''), timestamp) AS slowest
        FROM events
        WHERE event = '${WEB_VITALS_EVENT}'
          AND ${hostSql}
          AND timestamp > now() - interval ${RUM_WINDOW_DAYS} day
        GROUP BY load_id, metric
      )
      WHERE value >= 0 AND path != ''
    )
    GROUP BY page, device, metric
    ORDER BY loads DESC
    LIMIT 2000
  `;
}

const isVitalMetric = (value: string): value is VitalMetric =>
  (VITAL_METRICS as readonly string[]).includes(value);

const isDevice = (value: unknown): value is Exclude<VitalsDevice, "all"> =>
  value === "mobile" || value === "desktop" || value === "tablet";

/**
 * What a cause may look like. The project key is public, so anyone can send these
 * texts, and they end up in alerts, proposals and model input. Anything that is not
 * a plain selector, a plain address or a known timing part is dropped.
 */
const SELECTOR = /^[\w#.>:/[\]%-]{1,200}$/;
const RESOURCE = /^https?:\/\/[\w.-]+(:\d+)?\/[\w./%~@+=,:-]{0,300}$/;
const TIMING_PART = /^[a-z_]{1,40}$/;

const first = (value: unknown, shape: RegExp): string | undefined => {
  const [text] = Array.isArray(value) ? value : [];
  return typeof text === "string" && shape.test(text) ? text : undefined;
};

function causeOf(row: readonly unknown[]): VitalCause | undefined {
  const element = first(row[5], SELECTOR);
  const resource = first(row[6], RESOURCE);
  const slowestPart = first(row[7], TIMING_PART);
  if (!element && !resource && !slowestPart) return undefined;
  return {
    ...(element ? { element } : {}),
    ...(resource ? { resource } : {}),
    ...(slowestPart ? { slowest_part: slowestPart } : {}),
  };
}

/**
 * The rows of `rumQuery` as readings. A metric with too few page loads keeps its
 * count and has no value. Pages the site does not declare are left out, because a
 * visitor can put any path in an event.
 */
export function rumReadings(
  rows: readonly unknown[],
  origin: string,
  declared: ReadonlySet<string> | null,
  now: Date,
): VitalsReading[] {
  interface Group {
    page: string;
    device: Exclude<VitalsDevice, "all">;
    values: VitalValues;
    samples: Partial<Record<VitalMetric, number>>;
    causes: Partial<Record<VitalMetric, VitalCause>>;
  }
  const groups = new Map<string, Group>();
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const [page, device, name, p75, count] = row;
    const metric = String(name).toLowerCase();
    if (typeof page !== "string" || !isDevice(device) || !isVitalMetric(metric)) continue;
    if (page !== WHOLE_SITE && !page.startsWith("/")) continue;
    if (page !== WHOLE_SITE && declared && !declared.has(page)) continue;
    const key = `${page}|${device}`;
    const group = groups.get(key) ?? {
      page,
      device,
      values: { ...NO_VALUES },
      samples: {},
      causes: {},
    };
    groups.set(key, group);
    const loads = vitalNumber(count) ?? 0;
    group.samples[metric] = loads;
    if (loads < RUM_MIN_SAMPLES) continue;
    group.values[metric] = vitalNumber(p75);
    const cause = causeOf(row);
    if (cause) group.causes[metric] = cause;
  }

  const windowStart = new Date(now.getTime() - RUM_WINDOW_DAYS * 86_400_000);
  const readings = [...groups.values()].map((group): VitalsReading => {
    const site = group.page === WHOLE_SITE;
    const measured = anyValue(group.values);
    return {
      source: "rum",
      scope: site ? "origin" : "page",
      url: site ? origin : pageUrl(origin, group.page),
      device: group.device,
      status: measured ? "measured" : "no_data",
      ...(measured ? {} : { statusReason: "too_few_visits" }),
      values: group.values,
      tbt: null,
      percentile: 75,
      samples: group.samples,
      windowStart,
      windowEnd: now,
      ...(Object.keys(group.causes).length > 0 ? { causes: group.causes } : {}),
    };
  });
  const whole = readings.filter((r) => r.scope === "origin");
  // Rows come most-visited first, and a page nobody visits is not worth a row.
  const pages = readings
    .filter((r) => r.scope === "page" && r.status === "measured")
    .slice(0, RUM_MAX_PAGES);
  return [...whole, ...pages];
}

export async function readRealVisits(
  scope: Extract<AnalyticsScope, { status: "ok" }>,
  origin: string,
  declared: ReadonlySet<string> | null,
): Promise<VitalsReading[]> {
  const subject = {
    source: "rum",
    scope: "origin",
    url: origin,
    device: "all",
    percentile: 75,
  } as const;
  const host = hostFilter(scope.hosts);
  try {
    const response = await axios.post(
      queryUrl(getConfig().POSTHOG_API_URL, scope.projectId),
      { query: { kind: "HogQLQuery", query: rumQuery(host.sql), values: host.values } },
      { headers: { Authorization: `Bearer ${scope.queryKey}` }, timeout: 60_000 },
    );
    const rows = response.data?.results;
    if (!Array.isArray(rows)) return [withoutValues(subject, "failed", "no_rows_in_answer")];
    const readings = rumReadings(rows, origin, declared, new Date());
    return readings.length > 0 ? readings : [withoutValues(subject, "no_data", "no_events")];
  } catch (error: unknown) {
    logger.error({ origin, error: safeErrorMessage(error) }, "PostHog RUM fetch failed");
    return [withoutValues(subject, "failed", failureCode(error))];
  }
}

// ─── Search Console: not wired ───────────────────────────────────────────────

/**
 * Not called. Search Console has no API for its Core Web Vitals report; the
 * report's own data is CrUX, which `readCrux` reads directly.
 */
export async function fetchSearchConsoleVitals(domain: string): Promise<null> {
  logger.debug({ domain }, "Search Console offers no Core Web Vitals API; CrUX is its data");
  return null;
}
