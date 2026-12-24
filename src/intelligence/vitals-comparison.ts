/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Did a release change a page's Core Web Vital? (ADR-0016 Measure step)
 *
 * Only readings that are wholly of one release count: the release under test on one
 * side, the release just before it on the other. A field window that covers more
 * than one release belongs to none of them (`releaseOf` in web-vitals leaves it
 * unnamed), and readings taken after a later release name that one. Either way the
 * experiment has too little to judge and ends `inconclusive`.
 *
 * Both sides are of one source and one device. Lab and field are never averaged.
 */

import { sql } from "drizzle-orm";
import { getDb } from "../core/database/index.js";

const VITAL_COLUMNS = { page_lcp: "lcp", page_inp: "inp", page_cls: "cls" } as const;
export type VitalTargetMetric = keyof typeof VITAL_COLUMNS;

/** Readings needed on each side: one lab run is noise. */
export const VITALS_MIN_READINGS = 3;

export function isVitalTarget(metric: string): metric is VitalTargetMetric {
  return Object.hasOwn(VITAL_COLUMNS, metric);
}

/** The metric an opportunity's vitals finding was about, or null when it has none. */
export function vitalMetricOf(evidence: unknown): VitalTargetMetric | null {
  const signals = (evidence as { signals?: unknown } | null)?.signals;
  if (!Array.isArray(signals)) return null;
  for (const signal of signals) {
    const metric = (signal as { evidence?: { metric?: unknown } } | null)?.evidence?.metric;
    const target = `page_${String(metric)}`;
    if (isVitalTarget(target)) return target;
  }
  return null;
}

export interface VitalsBasis {
  readonly source: string;
  readonly device: string;
  readonly release: string;
  readonly previousRelease: string | null;
}

export interface VitalsComparison {
  readonly baseline: number | null;
  readonly measured: number | null;
  readonly delta: number | null;
  readonly sampleCountBaseline: number;
  readonly sampleCountMeasured: number;
  readonly basis?: VitalsBasis;
}

const NOT_COMPARABLE: VitalsComparison = {
  baseline: null,
  measured: null,
  delta: null,
  sampleCountBaseline: 0,
  sampleCountMeasured: 0,
};

export async function compareVitals(
  metric: VitalTargetMetric,
  clientId: string,
  pagePath: string,
  windows: {
    readonly baselineStart: Date;
    readonly baselineEnd: Date;
    readonly measurementStart: Date;
    readonly measurementEnd: Date;
  },
  release: string | null,
): Promise<VitalsComparison> {
  if (!release) return NOT_COMPARABLE;
  const value = sql.raw(VITAL_COLUMNS[metric]);
  const before = sql`side = 'before'`;
  const after = sql`side = 'after'`;

  // `previous` is null when no release was known before this one. Lab runs of that
  // time carry no release either, and they are of whatever was live just before.
  const result = await getDb().execute(sql`
    WITH previous AS (
      SELECT (
        SELECT release_contract_id
        FROM web_vitals
        WHERE client_id = ${clientId}::uuid
          AND measured_at >= ${windows.baselineStart} AND measured_at < ${windows.baselineEnd}
          AND release_contract_id IS NOT NULL AND release_contract_id <> ${release}
        ORDER BY measured_at DESC
        LIMIT 1
      ) AS id
    ),
    readings AS (
      SELECT v.source, COALESCE(v.device, 'mobile') AS device, v.${value}::float8 AS value,
             p.id AS previous_release,
             CASE
               WHEN v.release_contract_id = ${release}
                 AND v.measured_at >= ${windows.measurementStart}
                 AND v.measured_at <= ${windows.measurementEnd} THEN 'after'
               WHEN v.measured_at >= ${windows.baselineStart} AND v.measured_at < ${windows.baselineEnd}
                 AND (v.release_contract_id = p.id
                   OR (v.source = 'psi' AND p.id IS NULL AND v.release_contract_id IS NULL)) THEN 'before'
             END AS side
      FROM web_vitals v CROSS JOIN previous p
      WHERE v.client_id = ${clientId}::uuid
        AND v.status = 'measured' AND v.scope = 'page' AND v.${value} IS NOT NULL
        AND reporting.path_from_url(v.url) = ${pagePath}
        AND v.measured_at >= ${windows.baselineStart} AND v.measured_at <= ${windows.measurementEnd}
    ),
    grouped AS (
      SELECT source, device, previous_release,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY value) FILTER (WHERE ${before}) AS baseline,
             count(*) FILTER (WHERE ${before})::int AS baseline_readings,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY value) FILTER (WHERE ${after}) AS measured,
             count(*) FILTER (WHERE ${after})::int AS measured_readings
      FROM readings
      WHERE side IS NOT NULL
      GROUP BY source, device, previous_release
    )
    -- Enough on both sides first, then visitors before a lab run, then phones.
    SELECT * FROM grouped
    ORDER BY (LEAST(baseline_readings, measured_readings) >= ${VITALS_MIN_READINGS}) DESC,
             array_position(ARRAY['rum', 'crux', 'psi'], source::text),
             (device = 'mobile') DESC, device
    LIMIT 1
  `);

  const [row] = (result as unknown as { rows: VitalsRow[] }).rows;
  if (!row) return NOT_COMPARABLE;
  const { baseline, measured } = row;
  return {
    baseline,
    measured,
    delta: baseline !== null && measured !== null ? measured - baseline : null,
    sampleCountBaseline: row.baseline_readings,
    sampleCountMeasured: row.measured_readings,
    basis: {
      source: row.source,
      device: row.device,
      release,
      previousRelease: row.previous_release,
    },
  };
}

interface VitalsRow {
  readonly source: string;
  readonly device: string;
  readonly previous_release: string | null;
  readonly baseline: number | null;
  readonly baseline_readings: number;
  readonly measured: number | null;
  readonly measured_readings: number;
}
