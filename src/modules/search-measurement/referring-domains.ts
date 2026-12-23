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

import { dataForSeoSpendGate } from "../../build-intelligence/provider-spend.js";
import type { DataForSeoClient, DataForSeoSpendGate } from "../../services/dataforseo.js";
import { shiftDate } from "./search-console.js";
import type { ReferringDomainStore } from "./store.js";

/** One less than the weekly cadence, so a run a few minutes early still counts as the next week. */
export const MIN_INTERVAL_DAYS = 6;

/**
 * What a backlinks summary reserves when the price table cannot bound it:
 * DataForSEO bills $0.024 per task plus $0.000036 per row (price table in
 * services/dataforseo.ts) and the docs say the endpoint returns one row per
 * target, so this is an upper bound. The reported cost replaces it afterwards.
 */
export const SUMMARY_RESERVE_USD = 0.03;

/**
 * The shared gate admits an unpriced call at $0, which lets it pass a ceiling
 * that has nothing left. Here every call reserves a positive amount.
 */
export function referringDomainSpendGate(input: {
  clientId: string;
  date: string;
  dir?: string;
  now?: () => Date;
}): DataForSeoSpendGate {
  const gate = dataForSeoSpendGate({
    clientId: input.clientId,
    buildId: `referring-domains:${input.date}`,
    dir: input.dir,
    now: input.now,
  });
  return {
    reserve: (endpoint, estimatedUsd) =>
      gate.reserve(endpoint, estimatedUsd ?? SUMMARY_RESERVE_USD),
    settle: (reservationId, reportedUsd) => gate.settle(reservationId, reportedUsd),
  };
}

export type BacklinkSource = Pick<DataForSeoClient, "getBacklinkProfile">;

export type SnapshotOutcome = "stored" | "recent_snapshot_exists" | "no_profile_returned";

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
  const profile = await source.getBacklinkProfile(target);
  // The client maps a failed task and an absent field to 0, so an all-zero
  // profile is not evidence that the site has no referring domain.
  if (!profile.referringDomains && !profile.totalBacklinks && !profile.domainRating) {
    return "no_profile_returned";
  }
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
