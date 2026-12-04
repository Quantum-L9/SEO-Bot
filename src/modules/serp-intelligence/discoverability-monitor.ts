/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Discoverability extensions of SERP intelligence (campaign 10, lane 2).
 *
 * - `serp:submit-for-indexing` submits a site to search engines only after the
 *   live origin passes the discoverability verifier. Disabled by default, and
 *   every adapter is dry-run by default (src/services/search-submission.ts).
 * - `serp:discoverability-rank-monitor` checks, through the existing
 *   DataForSeoClient, whether the ranking URL for each tracked keyword sits on
 *   the production origin. A ranking URL on another host (a stale site, an
 *   old domain) is the search-side symptom of a canonical-origin mismatch.
 *   Disabled by default; keyword count is capped and DataForSeoClient keeps
 *   its own per-query call cap.
 */

import type { Job } from "bullmq";
import { getConfig } from "../../core/config.js";
import { createModuleLogger } from "../../core/logger.js";
import { DataForSeoClient } from "../../services/dataforseo.js";
import { getNotificationService } from "../../services/notifications.js";
import {
  createSubmissionAdapters,
  type SubmissionResult,
  submitForIndexing,
} from "../../services/search-submission.js";
import {
  notifyVerificationOutcome,
  runDiscoverabilityVerification,
} from "../web-vitals/discoverability-job.js";
import { monitoringTargetFromClient } from "../web-vitals/discoverability-site-spec.js";

const logger = createModuleLogger("discoverability-serp");

export const SUBMIT_FOR_INDEXING_JOB = "serp:submit-for-indexing";
export const RANK_MONITOR_JOB = "serp:discoverability-rank-monitor";

export interface RankObservation {
  keyword: string;
  position: number | null;
  url: string | null;
  onProductionOrigin: boolean | null;
}

export interface RankMonitorResult {
  origin: string;
  observations: RankObservation[];
  offOriginRankings: RankObservation[];
}

type RankingSource = Pick<DataForSeoClient, "getRankings">;

/** Bounded: at most `maxKeywords` keywords, each one DataForSEO query. */
export async function monitorProductionOriginRankings(
  productionOrigin: string,
  keywords: string[],
  maxKeywords: number,
  source: RankingSource,
): Promise<RankMonitorResult> {
  const origin = new URL(productionOrigin);
  const observations: RankObservation[] = [];
  for (const keyword of keywords.slice(0, maxKeywords)) {
    const ranking = await source.getRankings(keyword, origin.hostname);
    const onProductionOrigin = ranking.url ? new URL(ranking.url).origin === origin.origin : null;
    observations.push({
      keyword,
      position: ranking.position,
      url: ranking.url,
      onProductionOrigin,
    });
  }
  return {
    origin: origin.origin,
    observations,
    offOriginRankings: observations.filter((o) => o.onProductionOrigin === false),
  };
}

function trackedKeywords(clientConfig: unknown): string[] {
  const list = (clientConfig as { targetKeywords?: Array<{ keyword?: unknown }> } | null)
    ?.targetKeywords;
  return Array.isArray(list)
    ? list.map((k) => k.keyword).filter((k): k is string => typeof k === "string")
    : [];
}

async function rankMonitor(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return;
  const target = monitoringTargetFromClient(clientDomain, clientConfig);
  const result = await monitorProductionOriginRankings(
    target.productionOrigin,
    trackedKeywords(clientConfig),
    getConfig().DISCOVERABILITY_MAX_KEYWORDS,
    new DataForSeoClient(),
  );
  logger.info(
    { clientId, origin: result.origin, observations: result.observations.length },
    "Rank origin check",
  );
  if (result.offOriginRankings.length > 0) {
    await getNotificationService().sendAlert({
      title: `Rankings point off the production origin: ${clientDomain}`,
      message: result.offOriginRankings
        .map((o) => `${o.keyword}: #${o.position} ${o.url}`)
        .join("\n"),
      severity: "warning",
      clientDomain,
      module: "serp-intelligence",
      data: { result },
    });
  }
}

/** Verifies first; submits only a site that passes, so an undiscoverable site is never pushed. */
export async function submitVerifiedSite(job: Job): Promise<SubmissionResult[] | null> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return null;
  const config = getConfig();
  const outcome = await runDiscoverabilityVerification(
    clientConfig,
    config.DISCOVERABILITY_CONTRACT_SOURCE,
  );
  if (outcome.status !== "verified" || outcome.report.status !== "pass") {
    await notifyVerificationOutcome(clientDomain, outcome);
    logger.warn(
      { clientId, status: outcome.status },
      "Submission skipped: site is not verified discoverable",
    );
    return null;
  }
  const results = await submitForIndexing(
    {
      siteUrl: outcome.report.origin,
      sitemapUrl: outcome.report.sitemapFiles[0] ?? null,
      urls: outcome.report.indexableUrls,
      searchConsoleProperty: outcome.spec.search_console_property,
    },
    createSubmissionAdapters(config),
  );
  logger.info(
    { clientId, results: results.map((r) => `${r.mechanism}:${r.status}`) },
    "Search submission",
  );
  return results;
}

export function registerDiscoverabilitySerpHandlers(scheduler: {
  registerHandler: (name: string, handler: (job: Job) => Promise<void>) => void;
}): void {
  scheduler.registerHandler(SUBMIT_FOR_INDEXING_JOB, async (job) => {
    await submitVerifiedSite(job);
  });
  scheduler.registerHandler(RANK_MONITOR_JOB, rankMonitor);
}
