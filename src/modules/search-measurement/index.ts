/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Search measurement jobs. Zero tokens, client scoped, shipped disabled in the
 * scheduler registry, and each a no-op for a client whose capability is off:
 *   - `serp:pull-search-console` (free): capability `search_performance`;
 *   - `links:snapshot-referring-domains` (PAID): capability `referring_domains`.
 */

import type { Job } from "bullmq";
import { getConfig } from "../../core/config.js";
import { getDb } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import { bareHost } from "../../services/client-host.js";
import { DataForSeoClient } from "../../services/dataforseo.js";
import { capabilityGate } from "../web-vitals/discoverability-job.js";
import {
  asDiscoverabilityCapability,
  REFERRING_DOMAINS_CAPABILITY,
  SEARCH_PERFORMANCE_CAPABILITY,
  searchConsoleProperty,
} from "./client-config.js";
import { type HostClaim, verifyPropertyOwnership } from "./property-ownership.js";
import {
  type BacklinkSource,
  referringDomainSpendGate,
  snapshotReferringDomains,
} from "./referring-domains.js";
import {
  SearchConsoleClient,
  SearchConsoleError,
  type SearchConsoleSource,
  syncSearchConsolePerformance,
} from "./search-console.js";
import {
  DrizzleReferringDomainStore,
  DrizzleSearchConsoleStore,
  type ReferringDomainStore,
  type SearchConsoleStore,
} from "./store.js";

const logger = createModuleLogger("search-measurement");

export const PULL_SEARCH_CONSOLE_JOB = "serp:pull-search-console";
export const SNAPSHOT_REFERRING_DOMAINS_JOB = "links:snapshot-referring-domains";

type MeasurementJob = Pick<Job, "data">;

export async function pullSearchConsole(
  job: MeasurementJob,
  deps: {
    source?: SearchConsoleSource;
    store?: SearchConsoleStore;
    ownedByAnother?: (claim: HostClaim) => Promise<boolean>;
    now?: () => Date;
  } = {},
): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (
    !clientId ||
    !capabilityGate(job.data, asDiscoverabilityCapability(SEARCH_PERFORMANCE_CAPABILITY), logger)
  )
    return;
  const property = searchConsoleProperty(clientDomain, clientConfig);
  const ownership = await verifyPropertyOwnership(
    property,
    { id: clientId, domain: clientDomain, config: clientConfig },
    deps.ownedByAnother,
  );
  if (!ownership.owned) {
    throw new SearchConsoleError(
      "property_refused",
      `Search Console property refused: ${ownership.reason}`,
    );
  }
  const result = await syncSearchConsolePerformance({
    clientId,
    property,
    source: deps.source ?? new SearchConsoleClient(getConfig().GOOGLE_SERVICE_ACCOUNT_JSON),
    store: deps.store ?? new DrizzleSearchConsoleStore(getDb()),
    now: (deps.now ?? (() => new Date()))(),
  });
  logger.info({ clientId, property, ...result }, "Search Console performance synced");
}

/** Spend is recorded under the id builds use, so one client has one budget. */
function ledgerClientId(clientId: string, clientConfig: unknown): string {
  const canonical = (clientConfig as { canonicalClientId?: unknown } | null | undefined)
    ?.canonicalClientId;
  return typeof canonical === "string" && canonical.trim() ? canonical.trim() : clientId;
}

export async function snapshotClientReferringDomains(
  job: MeasurementJob,
  deps: {
    source?: BacklinkSource;
    store?: ReferringDomainStore;
    spendDir?: string;
    now?: () => Date;
  } = {},
): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (
    !clientId ||
    !capabilityGate(job.data, asDiscoverabilityCapability(REFERRING_DOMAINS_CAPABILITY), logger)
  )
    return;
  const target = bareHost(String(clientDomain ?? ""));
  if (!target) {
    logger.warn({ clientId, outcome: "skipped", reason: "no_usable_domain" }, "Snapshot skipped");
    return;
  }
  const now = deps.now ?? (() => new Date());
  const outcome = await snapshotReferringDomains({
    clientId,
    target,
    source:
      deps.source ??
      new DataForSeoClient(
        undefined,
        referringDomainSpendGate({
          clientId: ledgerClientId(clientId, clientConfig),
          jobName: SNAPSHOT_REFERRING_DOMAINS_JOB,
          dir: deps.spendDir,
          now,
        }),
      ),
    store: deps.store ?? new DrizzleReferringDomainStore(getDb()),
    now: now(),
  });
  const log =
    outcome === "no_profile_returned" || outcome === "task_failed" ? logger.warn : logger.info;
  log.call(logger, { clientId, target, outcome }, "Referring-domain snapshot");
}

export function registerSearchMeasurementHandlers(scheduler: {
  registerHandler: (name: string, handler: (job: Job) => Promise<void>) => void;
}): void {
  scheduler.registerHandler(PULL_SEARCH_CONSOLE_JOB, (job) => pullSearchConsole(job));
  scheduler.registerHandler(SNAPSHOT_REFERRING_DOMAINS_JOB, (job) =>
    snapshotClientReferringDomains(job),
  );
}
