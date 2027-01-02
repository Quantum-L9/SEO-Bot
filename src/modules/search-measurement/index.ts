/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Search measurement jobs. Zero tokens, client scoped, and each a no-op for a client
 * whose capability is off:
 *   - `serp:pull-search-console` (free, scheduled): capability `search_performance`;
 *   - `links:snapshot-referring-domains` (PAID, shipped disabled in the scheduler
 *     registry): capability `referring_domains`.
 */

import type { Job } from "bullmq";
import { getConfig } from "../../core/config.js";
import { getDb } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import { bareHost } from "../../services/client-host.js";
import { getNotificationService } from "../../services/notifications.js";
import { scheduledDataForSeo } from "../../services/scheduled-dataforseo.js";
import { capabilityGate } from "../web-vitals/discoverability-job.js";
import {
  asDiscoverabilityCapability,
  REFERRING_DOMAINS_CAPABILITY,
  SEARCH_PERFORMANCE_CAPABILITY,
  searchConsoleProperty,
} from "./client-config.js";
import { type GrantStore, oauthClientOf, renewAccess } from "./google-grant.js";
import { type HostClaim, verifyPropertyOwnership } from "./property-ownership.js";
import { type BacklinkSource, snapshotReferringDomains } from "./referring-domains.js";
import {
  SearchConsoleClient,
  SearchConsoleError,
  type SearchConsoleSource,
  syncSearchConsolePerformance,
} from "./search-console.js";
import {
  DrizzleGrantStore,
  DrizzleReferringDomainStore,
  DrizzleSearchConsoleStore,
  type ReferringDomainStore,
  type SearchConsoleStore,
} from "./store.js";

const logger = createModuleLogger("search-measurement");

export const PULL_SEARCH_CONSOLE_JOB = "serp:pull-search-console";
export const SNAPSHOT_REFERRING_DOMAINS_JOB = "links:snapshot-referring-domains";

type MeasurementJob = Pick<Job, "data">;

/**
 * Search Console for one client: with the consent stored for it, else with the service
 * account. A consent that no longer works is never replaced by the service account.
 */
export async function searchConsoleSource(
  client: { id: string; domain: string },
  deps: { grants?: GrantStore; fetchImpl?: typeof fetch; now?: () => Date } = {},
): Promise<SearchConsoleSource> {
  const config = getConfig();
  const grants = deps.grants ?? new DrizzleGrantStore(getDb());
  const grant = await grants.find(client.id);
  const { fetchImpl, now = () => new Date() } = deps;
  if (!grant) return new SearchConsoleClient(config.GOOGLE_SERVICE_ACCOUNT_JSON, { fetchImpl });
  const oauth = oauthClientOf(config);
  if (!oauth)
    throw new SearchConsoleError(
      "not_configured",
      "a consent is stored, but GOOGLE_OAUTH_CLIENT_ID, _CLIENT_SECRET and _REDIRECT_URL are not all set",
    );
  return new SearchConsoleClient(undefined, {
    fetchImpl,
    authorize: (send) =>
      renewAccess({
        client: oauth,
        clientId: client.id,
        grant,
        store: grants,
        send,
        now: now(),
        onRefused: () =>
          getNotificationService().sendAlert({
            title: "Search Console needs a new consent",
            message:
              "Google no longer renews the access to this client's Search Console, so no new search data arrives. Run the operation search-console-link for the client and open the link.",
            severity: "critical",
            clientDomain: client.domain,
            module: "search-measurement",
          }),
      }),
  });
}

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
    source: deps.source ?? (await searchConsoleSource({ id: clientId, domain: clientDomain })),
    store: deps.store ?? new DrizzleSearchConsoleStore(getDb()),
    now: (deps.now ?? (() => new Date()))(),
  });
  logger.info({ clientId, property, ...result }, "Search Console performance synced");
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
  const { clientId, clientDomain } = job.data;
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
      scheduledDataForSeo(job.data, SNAPSHOT_REFERRING_DOMAINS_JOB, { dir: deps.spendDir, now }),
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
