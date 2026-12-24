/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * What a vitals reading is, and what may be concluded from it. Pure: no provider
 * is called and nothing is stored here.
 *
 * Three rules hold everywhere:
 *  - A value that was not measured is null, never 0 and never "good".
 *  - A lab run has no real interactions, so it has a TBT and never an INP.
 *  - Two readings are compared only when they are of the same metric, page or
 *    origin, and device.
 */

export const VITAL_METRICS = ["lcp", "inp", "cls", "fcp", "ttfb"] as const;
export type VitalMetric = (typeof VITAL_METRICS)[number];
export type VitalValues = Record<VitalMetric, number | null>;

/** The three metrics Google's assessment is made of. */
export const CORE_METRICS = ["lcp", "inp", "cls"] as const satisfies readonly VitalMetric[];

/** Google's published limits, at the 75th percentile (web.dev/articles/vitals). */
export const VITAL_LIMITS: Readonly<Record<VitalMetric, { good: number; poor: number }>> = {
  lcp: { good: 2500, poor: 4000 }, // ms
  inp: { good: 200, poor: 500 }, // ms
  cls: { good: 0.1, poor: 0.25 }, // score
  fcp: { good: 1800, poor: 3000 }, // ms
  ttfb: { good: 800, poor: 1800 }, // ms
};

export type VitalRating = "good" | "needs_improvement" | "poor" | "not_assessed";

/** `psi` is a lab run. `crux` and `rum` are real visits, at the 75th percentile. */
export type VitalsSource = "psi" | "crux" | "rum";
export type VitalsScope = "page" | "origin";
export type VitalsDevice = "mobile" | "desktop" | "tablet" | "all";

/**
 * `measured`: at least one value. `no_data`: the provider answered and has
 * nothing (too few visits). `failed`: the provider did not answer usefully.
 */
export type ReadingStatus = "measured" | "no_data" | "failed";

/** What a real visit's browser named as the cause of a metric. */
export interface VitalCause {
  readonly element?: string;
  readonly resource?: string;
  readonly slowest_part?: string;
}

export interface VitalsReading {
  readonly source: VitalsSource;
  readonly scope: VitalsScope;
  readonly url: string;
  readonly device: VitalsDevice;
  readonly status: ReadingStatus;
  /** Why there is no value. A fixed code, never provider text. */
  readonly statusReason?: string;
  readonly values: VitalValues;
  /** Total Blocking Time in ms. Lab only, and never a stand-in for INP. */
  readonly tbt: number | null;
  /** 75 for field data, null for a single lab run. */
  readonly percentile: number | null;
  /** Page loads behind each value, where the source says. */
  readonly samples?: Partial<Record<VitalMetric, number>>;
  /** The time the values cover. Null for a lab run, which is one moment. */
  readonly windowStart: Date | null;
  readonly windowEnd: Date | null;
  readonly causes?: Partial<Record<VitalMetric, VitalCause>>;
}

export const NO_VALUES: VitalValues = { lcp: null, inp: null, cls: null, fcp: null, ttfb: null };

/**
 * A provider's value as a number. CrUX returns CLS as a decimal string. Anything
 * that is not a finite number of zero or more is no reading; zero is a reading.
 */
export function vitalNumber(value: unknown): number | null {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function rateVital(metric: VitalMetric, value: number | null | undefined): VitalRating {
  if (value === null || value === undefined) return "not_assessed";
  const limits = VITAL_LIMITS[metric];
  if (value <= limits.good) return "good";
  return value > limits.poor ? "poor" : "needs_improvement";
}

/**
 * Google's Core Web Vitals assessment, from LCP, INP and CLS only. One poor
 * metric is enough to call it poor. "Good" needs LCP and CLS both measured; INP
 * may be missing, because many pages have too few interactions (PageSpeed
 * Insights applies the same rule). With LCP or CLS missing and nothing bad seen,
 * there is no assessment.
 */
export function assessVitals(values: VitalValues): VitalRating {
  const ratings = CORE_METRICS.map((metric) => rateVital(metric, values[metric]));
  if (ratings.includes("poor")) return "poor";
  if (ratings.includes("needs_improvement")) return "needs_improvement";
  return values.lcp !== null && values.cls !== null ? "good" : "not_assessed";
}

/** Same page or origin and device: the only readings that may be compared. */
export function subjectKey(reading: Pick<VitalsReading, "url" | "scope" | "device">): string {
  return `${reading.scope}|${reading.url}|${reading.device}`;
}

export interface PoorVital {
  readonly key: string;
  readonly source: VitalsSource;
  readonly scope: VitalsScope;
  readonly url: string;
  readonly device: VitalsDevice;
  readonly metric: VitalMetric;
  readonly value: number;
}

/** Every core metric a reading rates poor. */
export function poorVitals(readings: readonly VitalsReading[]): PoorVital[] {
  return readings.flatMap((reading) =>
    CORE_METRICS.flatMap((metric) => {
      const value = reading.values[metric];
      if (value === null || rateVital(metric, value) !== "poor") return [];
      const { source, scope, url, device } = reading;
      const key = `${source}|${subjectKey(reading)}|${metric}`;
      return [{ key, source, scope, url, device, metric, value }];
    }),
  );
}

export interface VitalDisagreement {
  readonly key: string;
  readonly scope: VitalsScope;
  readonly url: string;
  readonly device: VitalsDevice;
  readonly metric: VitalMetric;
  readonly good: { readonly source: VitalsSource; readonly value: number };
  readonly poor: { readonly source: VitalsSource; readonly value: number };
}

/** Core metrics that one source rates good and another poor, for one subject. */
export function vitalDisagreements(readings: readonly VitalsReading[]): VitalDisagreement[] {
  const subjects = new Map<string, VitalsReading[]>();
  for (const reading of readings) {
    const key = subjectKey(reading);
    subjects.set(key, [...(subjects.get(key) ?? []), reading]);
  }
  return [...subjects.values()].flatMap((group) =>
    CORE_METRICS.flatMap((metric) => {
      const rated = (rating: VitalRating) => {
        const reading = group.find((r) => rateVital(metric, r.values[metric]) === rating);
        const value = reading?.values[metric];
        return reading && typeof value === "number" ? { source: reading.source, value } : null;
      };
      const good = rated("good");
      const poor = rated("poor");
      const [subject] = group;
      if (!good || !poor || !subject) return [];
      const { scope, url, device } = subject;
      const key = `${subjectKey(subject)}|${metric}|${good.source}|${poor.source}`;
      return [{ key, scope, url, device, metric, good, poor }];
    }),
  );
}
