/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/** The one reading that stands for a client's site where only one fits. */

import { and, desc, eq, gte, isNotNull } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import { assessVitals, rateVital, type VitalRating } from "./assessment.js";

/** A reading older than this no longer describes the site. */
const HEADLINE_MAX_AGE_MS = 14 * 86_400_000;

type VitalsRow = Pick<
  typeof schema.webVitals.$inferSelect,
  "source" | "scope" | "device" | "url" | "lcp" | "inp" | "cls" | "measuredAt"
>;

export interface HeadlineVitals {
  readonly source: string;
  readonly scope: string;
  readonly device: string;
  readonly url: string;
  readonly measuredAt: Date;
  readonly rating: VitalRating;
  readonly lcp: { readonly value: number | null; readonly rating: VitalRating };
  readonly inp: { readonly value: number | null; readonly rating: VitalRating };
  readonly cls: { readonly value: number | null; readonly rating: VitalRating };
}

/** Real visits to the whole site first, phones before desktops, a lab run last. */
function rank(row: VitalsRow): number {
  const device = row.device === "mobile" ? 0 : 1;
  if (row.scope === "origin") return (row.source === "rum" ? 0 : 2) + device;
  // The home page's address is the bare origin (vitals-routes.ts).
  if (row.source === "psi" && new URL(row.url).pathname === "/") return 4 + device;
  return Number.POSITIVE_INFINITY;
}

/** Picks from measured rows, newest first. One reading, so the metrics belong together. */
export function headlineOf(rows: readonly VitalsRow[]): HeadlineVitals | null {
  let best: VitalsRow | null = null;
  for (const row of rows) {
    if (rank(row) < (best ? rank(best) : Number.POSITIVE_INFINITY)) best = row;
  }
  if (!best) return null;
  const { lcp, inp, cls } = best;
  return {
    source: best.source,
    scope: best.scope ?? "page",
    device: best.device ?? "mobile",
    url: best.url,
    measuredAt: best.measuredAt,
    rating: assessVitals({ lcp, inp, cls, fcp: null, ttfb: null }),
    lcp: { value: lcp, rating: rateVital("lcp", lcp) },
    inp: { value: inp, rating: rateVital("inp", inp) },
    cls: { value: cls, rating: rateVital("cls", cls) },
  };
}

export async function headlineVitals(clientId: string): Promise<HeadlineVitals | null> {
  const v = schema.webVitals;
  const rows = await getDb()
    .select()
    .from(v)
    .where(
      and(
        eq(v.clientId, clientId),
        eq(v.status, "measured"),
        isNotNull(v.scope),
        gte(v.measuredAt, new Date(Date.now() - HEADLINE_MAX_AGE_MS)),
      ),
    )
    .orderBy(desc(v.measuredAt))
    .limit(500);
  return headlineOf(rows);
}
