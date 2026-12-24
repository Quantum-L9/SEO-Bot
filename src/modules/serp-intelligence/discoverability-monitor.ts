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
 *   Disabled by default; keyword count is capped, DataForSeoClient keeps its
 *   own per-query call cap, and every call is reserved on the spend ledger.
 */

import type { SearchMarket } from "@quantum-l9/bot-interop";
import { type Job, UnrecoverableError } from "bullmq";
import { getConfig } from "../../core/config.js";
import { createModuleLogger } from "../../core/logger.js";
import { type DataForSeoClient, DataForSeoTaskError } from "../../services/dataforseo.js";
import { getNotificationService } from "../../services/notifications.js";
import {
  capScheduledKeywords,
  failOnSpendRefusal,
  scheduledDataForSeo,
} from "../../services/scheduled-dataforseo.js";
import { clientSearchMarkets } from "../../services/search-markets.js";
import {
  createSubmissionAdapters,
  type SearchSubmissionAdapter,
  type SubmissionMechanism,
} from "../../services/search-submission.js";
import {
  type SubmissionReceipt,
  type SubmissionReceiptStore,
  submitChangedPages,
} from "../../services/submission-ledger.js";
import { productionSubmissionReceiptStore } from "../../services/submission-receipt-store.js";
import {
  type HostClaim,
  verifyPropertyOwnership,
} from "../search-measurement/property-ownership.js";
import {
  capabilityGate,
  notifyVerificationOutcome,
  runDiscoverabilityVerification,
} from "../web-vitals/discoverability-job.js";
import { monitoringTargetFromClient } from "../web-vitals/discoverability-site-spec.js";
import type { VerifierDeps } from "../web-vitals/discoverability-verifier.js";

const logger = createModuleLogger("discoverability-serp");

export const SUBMIT_FOR_INDEXING_JOB = "serp:submit-for-indexing";
export const RANK_MONITOR_JOB = "serp:discoverability-rank-monitor";

const GOOGLE: SubmissionMechanism = "google_search_console_sitemaps";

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

/**
 * Bounded: at most `maxKeywords` keywords, each one DataForSEO query. A keyword
 * whose task failed has no observation; when all of them failed, so does the check.
 */
export async function monitorProductionOriginRankings(
  productionOrigin: string,
  keywords: string[],
  maxKeywords: number,
  source: RankingSource,
  market: SearchMarket,
): Promise<RankMonitorResult> {
  const origin = new URL(productionOrigin);
  const observations: RankObservation[] = [];
  let failure: DataForSeoTaskError | undefined;
  for (const keyword of keywords.slice(0, maxKeywords)) {
    let ranking: Awaited<ReturnType<RankingSource["getRankings"]>>;
    try {
      ranking = await source.getRankings(keyword, origin.hostname, market);
    } catch (error: unknown) {
      if (!(error instanceof DataForSeoTaskError)) throw error;
      failure = error;
      logger.warn({ keyword, error: error.message }, "Rank origin check skipped a keyword");
      continue;
    }
    const onProductionOrigin = ranking.url ? new URL(ranking.url).origin === origin.origin : null;
    observations.push({
      keyword,
      position: ranking.position,
      url: ranking.url,
      onProductionOrigin,
    });
  }
  if (failure && observations.length === 0) throw failure;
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
  if (!clientId || !capabilityGate(job.data, "rank_monitor")) return;
  const target = monitoringTargetFromClient(clientDomain, clientConfig);
  const max = getConfig().DISCOVERABILITY_MAX_KEYWORDS;
  const markets = clientSearchMarkets(clientConfig);
  if (markets.status === "unresolved") {
    throw new UnrecoverableError(
      `SEARCH_MARKET_UNRESOLVED: ${markets.reason}. Nothing was checked: declare the client's geography`,
    );
  }
  const keywords = capScheduledKeywords(
    trackedKeywords(clientConfig).map((keyword) => ({ keyword })),
    max,
    { clientId, jobName: RANK_MONITOR_JOB, setting: "DISCOVERABILITY_MAX_KEYWORDS" },
  ).map((k) => k.keyword);
  let result: RankMonitorResult;
  try {
    result = await monitorProductionOriginRankings(
      target.productionOrigin,
      keywords,
      max,
      scheduledDataForSeo(job.data, RANK_MONITOR_JOB),
      markets.primary,
    );
  } catch (error: unknown) {
    failOnSpendRefusal(error, "rank origin check incomplete, nothing reported");
    throw error;
  }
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

export interface SubmitDeps {
  /** Defaults to the durable store; null means none is available. */
  store?: SubmissionReceiptStore | null;
  adapters?: SearchSubmissionAdapter[];
  verifier?: VerifierDeps;
  ownedByAnother?: (claim: HostClaim) => Promise<boolean>;
  now?: () => Date;
}

/**
 * Verifies first and submits only a site that passes, then only its new or
 * changed URLs (src/services/submission-ledger.ts). Without a durable receipt
 * store nothing is submitted. Nothing is written to a Search Console property
 * that is not the client's own; the other search engines still get the URLs.
 */
export async function submitVerifiedSite(
  job: Job,
  deps: SubmitDeps = {},
): Promise<SubmissionReceipt[] | null> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId || !capabilityGate(job.data, "submit")) return null;
  const store = deps.store === undefined ? productionSubmissionReceiptStore() : deps.store;
  if (!store) {
    logger.warn(
      { clientId, outcome: "skipped", reason: "no_durable_receipt_store" },
      "Submission skipped",
    );
    return null;
  }
  const config = getConfig();
  const outcome = await runDiscoverabilityVerification(
    clientConfig,
    config.DISCOVERABILITY_CONTRACT_SOURCE,
    deps.verifier,
  );
  if (outcome.status !== "verified" || outcome.report.status !== "pass") {
    await notifyVerificationOutcome(clientDomain, outcome);
    logger.warn(
      { clientId, status: outcome.status },
      "Submission skipped: site is not verified discoverable",
    );
    return null;
  }
  const { report } = outcome;
  const pages = report.indexableUrls.flatMap((url) => {
    const signature = report.pageSignatures[url];
    return signature ? [{ url, signature }] : [];
  });
  const property = outcome.spec.search_console_property ?? `${report.origin}/`;
  const ownership = await verifyPropertyOwnership(
    property,
    { id: clientId, domain: clientDomain, config: clientConfig },
    deps.ownedByAnother,
  );
  if (!ownership.owned) {
    logger.warn(
      { clientId, engine: GOOGLE, reason: ownership.reason },
      "Submission to Google skipped: the Search Console property is not the client's",
    );
  }
  const adapters =
    deps.adapters ?? createSubmissionAdapters({ ...config, NODE_ENV: process.env.NODE_ENV });
  const receipts = await submitChangedPages(
    {
      clientId,
      siteUrl: report.origin,
      sitemapUrl: report.sitemapFiles[0] ?? null,
      searchConsoleProperty: property,
      pages,
      verification: {
        contractVersion: report.contractVersion,
        checkedAt: report.checkedAt,
        reportStatus: "pass",
      },
      maxUrls: config.SEARCH_SUBMISSION_MAX_URLS,
      dryRun: process.env.NODE_ENV === "test" || config.SEARCH_SUBMISSION_DRY_RUN,
    },
    ownership.owned ? adapters : adapters.filter((adapter) => adapter.mechanism !== GOOGLE),
    store,
    deps.now,
  );
  logger.info(
    { clientId, receipts: receipts.map((r) => `${r.engine}:${r.outcome}:${r.urls.length}`) },
    "Search submission",
  );
  return receipts;
}

export function registerDiscoverabilitySerpHandlers(scheduler: {
  registerHandler: (name: string, handler: (job: Job) => Promise<void>) => void;
}): void {
  scheduler.registerHandler(SUBMIT_FOR_INDEXING_JOB, async (job) => {
    await submitVerifiedSite(job);
  });
  scheduler.registerHandler(RANK_MONITOR_JOB, rankMonitor);
}
