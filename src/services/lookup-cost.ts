/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * What looking a client up for its search terms costs at most, before anyone starts it.
 *
 * DataForSEO calls are priced with the table every call is reserved at. A model call is
 * reserved by the length of its prompt, so it is counted at what one reserved in the
 * rehearsal of 2026-12-30: the built service, the production settings, ten terms. The
 * client is one that `client-add` made: one market, no map lookups, no declared pages.
 */

import { estimateDataForSeoCostUsd } from "./dataforseo.js";

/** Reserved per model call in the rehearsal, rounded up. */
const GAP_SCORE_USD = 0.006;
const PLAN_USD = 0.0135;
const RELEVANCE_USD = 0.005;

/** What the weekly jobs take on at most (serp-intelligence, link-building). */
const PLANS_PER_WEEK = 3;
const RIVALS_PER_WEEK = 3;
const PROSPECTS_PER_WEEK = 20;
const WEEKS_PER_MONTH = 52 / 12;

const price = (endpoint: string, task: Record<string, unknown>): number =>
  estimateDataForSeoCostUsd(endpoint, [task]) ?? 0;

export interface LookupCost {
  /** Every day: the rankings. */
  dailyUsd: number;
  /** The dearest day of a week. */
  dearestDayUsd: number;
  monthlyUsd: number;
}

export function lookupCost(terms: number, priority: string): LookupCost {
  if (terms === 0) return { dailyUsd: 0, dearestDayUsd: 0, monthlyUsd: 0 };
  const ranking = price("/serp/google/organic/live/advanced", { depth: 20 });
  const analysed = priority === "critical" || priority === "high" ? terms : 0;
  const analysis =
    ranking +
    2 * price("/on_page/instant_pages", {}) +
    2 * price("/backlinks/summary/live", {}) +
    GAP_SCORE_USD;
  const monday = analysed * analysis + Math.min(analysed, PLANS_PER_WEEK) * PLAN_USD;
  // The rankings name the rivals, so link prospects follow with every priority.
  const tuesday =
    RIVALS_PER_WEEK * price("/backlinks/backlinks/live", { limit: 50 }) +
    price("/backlinks/backlinks/live", { limit: 2 * PROSPECTS_PER_WEEK }) +
    PROSPECTS_PER_WEEK * RELEVANCE_USD;
  const dailyUsd = terms * ranking;
  return {
    dailyUsd,
    dearestDayUsd: dailyUsd + Math.max(monday, tuesday),
    monthlyUsd: (7 * dailyUsd + monday + tuesday) * WEEKS_PER_MONTH,
  };
}
