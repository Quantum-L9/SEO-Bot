/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Referring-domain history: one DataForSEO backlinks summary per client and
 * week, through the existing client and the shared spend ledger. PAID.
 *
 * A snapshot younger than MIN_INTERVAL_DAYS is checked before the provider is
 * called, so a retried or repeated job never pays twice for a week.
 */

import { DataForSeoTaskError } from "../../services/dataforseo.js";
import { shiftDate } from "./search-console.js";
import type { ReferringDomainStore } from "./store.js";

/** One less than the weekly cadence, so a run a few minutes early still counts as the next week. */
export const MIN_INTERVAL_DAYS = 6;

export interface BacklinkSource {
  getBacklinkProfile(domain: string): Promise<{
    totalBacklinks: number;
    referringDomains: number;
    domainRating: number;
    /** True when the provider's row held a number of referring domains, so a 0 is a real 0. */
    observed?: boolean;
  }>;
}

export type SnapshotOutcome =
  | "stored"
  | "recent_snapshot_exists"
  | "no_profile_returned"
  | "task_failed";

export async function snapshotReferringDomains(input: {
  clientId: string;
  target: string;
  source: BacklinkSource;
  store: ReferringDomainStore;
  now: Date;
}): Promise<SnapshotOutcome> {
  const { clientId, target, source, store, now } = input;
  const today = now.toISOString().slice(0, 10);
  const latest = await store.latestSnapshotDate(clientId, target);
  if (latest !== null && latest > shiftDate(today, -MIN_INTERVAL_DAYS)) {
    return "recent_snapshot_exists";
  }
  let profile: Awaited<ReturnType<BacklinkSource["getBacklinkProfile"]>>;
  try {
    profile = await source.getBacklinkProfile(target);
  } catch (error) {
    // The provider answered that this one task failed: there is no observation.
    // A refused budget or an unreachable provider still fails the job.
    if (error instanceof DataForSeoTaskError) return "task_failed";
    throw error;
  }
  // An absent field is mapped to 0, so zeros alone are not evidence that the
  // site has no referring domain; the source has to say it read the number.
  const allZero = !profile.referringDomains && !profile.totalBacklinks && !profile.domainRating;
  if (allZero && profile.observed !== true) return "no_profile_returned";
  await store.save({
    clientId,
    target,
    snapshotDate: today,
    referringDomains: profile.referringDomains,
    // Referring domains without a single backlink cannot be: the count was not reported.
    backlinks: profile.totalBacklinks || (profile.referringDomains ? null : 0),
    domainRank: profile.domainRating || null,
    observedAt: now,
  });
  return "stored";
}
