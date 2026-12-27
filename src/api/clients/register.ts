/* L9_META
 * layer: api
 * role: canonical_website_handoff_ingress
 * status: active
 * version: 3.0.0
 */

import { isDeepStrictEqual } from "node:util";
import rateLimit from "@fastify/rate-limit";
import {
  assertWebsiteFactoryHandoffV3,
  buildSeoBotRegistrationAck,
  type ImprovementResult,
  type SeoBotProbe,
  type SeoBotRegistrationAck,
  type WebsiteFactoryHandoffV3,
} from "@quantum-l9/bot-interop";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { getDb, schema } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import { getScheduler } from "../../core/scheduler.js";
import { getLlmPort } from "../../llm/index.js";
import {
  discoverabilityFromHandoff,
  SiteSpecUnavailableError,
  validateHandoffSiteSpec,
} from "../../modules/web-vitals/discoverability-site-spec.js";
import {
  bareHost,
  FORMER_ADDRESSES_KEY,
  formerHosts,
  isProvisionalHost,
  withFormerAddress,
} from "../../services/client-host.js";
import {
  type MaintenanceProbe,
  type MaintenanceReadinessDeps,
  MaintenanceReadinessError,
  type MaintenanceReadinessResult,
  verifyMaintenanceReadiness,
} from "../../services/maintenance-readiness.js";
import { constantTimeEqual } from "../security.js";
import {
  type LastProductionRelease,
  productionRelease,
  READY_AT_MAX_AHEAD_MS,
  stampImprovements,
} from "./improvement-stamps.js";
import {
  type EnqueueMonitoringJob,
  enrollClientMonitoring,
  enrollmentPlan,
  enrollmentRecord,
  type MonitoringEnrollmentInput,
  PAID_BASELINE_MONITORING_JOBS,
  type PlannedJob,
  pendingEnrollment,
  settleEnrollment,
  VERIFY_DISCOVERABILITY_ENROLLMENT_JOB,
} from "./monitoring-enrollment.js";

const logger = createModuleLogger("api:register");

/**
 * The registration route's own limit: 10 handoffs per IP per minute, enforced by
 * @fastify/rate-limit on this route. It matches the strict tier of the app-wide
 * onRequest limiter in src/api/security.ts and does not replace it; this one
 * stays with the route wherever the route is mounted.
 */
export const REGISTER_RATE_LIMIT = { max: 10, timeWindow: 60_000 } as const;

/**
 * How far ahead of this server's clock a handoff's `emitted_at` may be. It
 * decides which release is current, so one stamped by a clock that is wrong by
 * more than this would make every later release look superseded.
 */
export const EMITTED_AT_MAX_AHEAD_MS = 5 * 60_000;

/** Attempts to store a registration whose row another handoff keeps changing. */
const MAX_WRITE_ATTEMPTS = 3;

export type RegisterClientRouteDeps = MaintenanceReadinessDeps & {
  /** Queue a baseline monitoring run. Defaults to the BullMQ scheduler. */
  enqueueJob?: EnqueueMonitoringJob;
};

const defaultEnqueue: EnqueueMonitoringJob = (jobName, data, opts) =>
  getScheduler().addJob(jobName, data, opts);

/**
 * Re-handoff merges, it does not replace. The handoff owns the keys
 * buildClientConfig writes; operator-set keys (`ownerEmail`, `aeoQueries`, …)
 * must survive a Website-Bot redeploy of the same site. JSONB `||` keeps the
 * existing object and lets the incoming top-level keys win.
 */
const mergedConfig = () => sql`${schema.clients.config} || excluded.config`;

/** The stored values a registration is decided against. */
function decidedAgainst(config: Record<string, unknown> | undefined): [unknown, unknown] {
  return [config?.website_factory_handoff, config?.last_production_release];
}

/**
 * True while the row still records what this registration was decided against: the
 * stored handoff, which orders releases, and the last production release, which its
 * pages are compared with and an operator can withdraw at any time. The upsert
 * carries it, so a registration that lost a race replaces nothing and is decided
 * again. The stored values are compared as they are and never parsed as timestamps
 * in SQL, where a malformed `emittedAt` would fail the statement.
 */
function storedDecisionIs(config: Record<string, unknown> | undefined): SQL {
  const [handoff, release] = decidedAgainst(config).map((value) =>
    value === undefined ? null : JSON.stringify(value),
  );
  const stored = schema.clients.config;
  return sql`${stored} -> 'website_factory_handoff' is not distinct from ${handoff}::jsonb and ${stored} -> 'last_production_release' is not distinct from ${release}::jsonb`;
}

function bearerToken(header: string | undefined): string {
  return typeof header === "string" && header.startsWith("Bearer ")
    ? header.slice("Bearer ".length).trim()
    : "";
}
function normalizeDomain(domain: string): string {
  return domain
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "")
    .toLowerCase();
}

/**
 * The 400 body for a handoff bot-interop refused. A refusal of its
 * `discoverability_site_spec` (bot-interop 1.9.0 validates the spec's shape)
 * is reported as the invalid site spec it is, the same as one the site-spec
 * loader refuses.
 */
function handoffRejection(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("discoverability_site_spec")
    ? { registered: false, error: "invalid discoverability_site_spec", detail: message }
    : { registered: false, error: message };
}

/**
 * The discoverability part of the client config.
 *
 *  - `provided`: the handoff carried a site spec. The client's
 *    `discoverability` block is replaced by the merged block, with `verify`
 *    switched on. That does not depend on DISCOVERABILITY_CONTRACT_SOURCE:
 *    without it the verifier fails closed with a critical finding (ADR-0020),
 *    which is what makes the missing source visible.
 *  - `site_spec_unavailable`: the handoff carried none. A site spec stored by
 *    an earlier handoff is no longer vouched for, so its `verify` is switched
 *    off (`discoverability` is then the stored block with `verify: false`). A
 *    client with no stored handoff spec has nothing changed.
 */
type DiscoverabilityConfig =
  | {
      discoverability_site_spec_status: "provided";
      discoverability: Record<string, unknown>;
    }
  | {
      discoverability_site_spec_status: "site_spec_unavailable";
      discoverability?: Record<string, unknown>;
    };

/** What a handoff resolves to: the config part, and what to verify now, if anything. */
interface HandoffDiscoverability {
  config: DiscoverabilityConfig;
  /** `EnrollmentPlanInput.verifyKey`; also set for a check that was planned and never queued. */
  verifyKey?: string;
  /** The spec this handoff carried, if any. */
  siteSpec?: { origin: string; digest: string };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * How the PostHog project a handoff names relates to the one on the client row.
 * The row's project is only ever filled in, never replaced: an operator may have
 * mapped it on purpose, and a replaced one would silently read another project.
 */
type AnalyticsMapping = "stored" | "matches" | "conflict";

function analyticsMapping(
  contract: WebsiteFactoryHandoffV3,
  storedProjectId: string | null | undefined,
): AnalyticsMapping | undefined {
  if (contract.analytics === undefined) return undefined;
  const stored = storedProjectId?.trim();
  if (!stored) return "stored";
  return stored === contract.analytics.project_id ? "matches" : "conflict";
}

function buildClientConfig(
  contract: WebsiteFactoryHandoffV3,
  discoverability: DiscoverabilityConfig,
  release: LastProductionRelease | undefined,
  analytics: AnalyticsMapping | undefined,
  readiness?: MaintenanceReadinessResult,
) {
  const repo = contract.site.repository;
  const deployment = contract.site.deployment;
  return {
    ...discoverability,
    // Written by a production release only, so a preview never becomes the
    // release that later ones are compared with.
    ...(release ? { last_production_release: release } : {}),
    // The outcome only. The project id stays in its own column, which no client
    // API returns, and the handoff's host is never used for a query.
    ...(analytics
      ? { analytics_mapping: { status: analytics, contractId: contract.contract_id } }
      : {}),
    // Kept once written. The insight report is paid, and a project that a release
    // filled in must not start it (behavior-intelligence/index.ts).
    ...(analytics === "stored" ? { posthog_project_from_handoff: true } : {}),
    canonicalClientId: contract.client.id,
    targetKeywords: contract.seo.target_keywords.map((item) => ({
      keyword: item.keyword,
      priority: item.priority,
      ...(item.target_page === undefined ? {} : { targetPage: item.target_page }),
    })),
    competitorUrls: contract.seo.competitor_urls,
    vercelUrl: deployment.deployment_url,
    industry: contract.client.industry,
    city: contract.client.city,
    state: contract.client.state,
    // As declared, for the search market of every ranking. Absent when an older
    // Website-Bot sent the handoff; what an earlier one declared is then kept.
    ...(contract.geography ? { geography: contract.geography } : {}),
    website_factory_handoff: {
      protocol: contract.protocol,
      schemaVersion: contract.schema_version,
      contractId: contract.contract_id,
      receiptId: contract.proof.receipt_id,
      sourceDigest: contract.proof.source_digest,
      distDigest: contract.proof.dist_digest,
      contractDigest: contract.integrity.payload_digest,
      emittedAt: contract.emitted_at,
      // The probes are kept beside verifiedAt so a repeat of this same handoff
      // is acknowledged from the record, without probing GitHub again.
      ...(readiness
        ? { verifiedAt: readiness.verifiedAt, probes: ackProbes(readiness.probes) }
        : {}),
    },
    site_deployment: {
      status: readiness ? "ready" : "inactive",
      transport: contract.site.maintenance.transport,
      githubCredentialRef:
        readiness?.githubCredentialRef ?? contract.site.maintenance.github_credential_ref,
      vercelDeployHookRef:
        readiness?.vercelDeployHookRef ?? contract.site.maintenance.vercel_deploy_hook_ref,
      websiteBotRepo: repo.full_name,
      repositoryId: repo.repository_id,
      sourceBranch: repo.branch,
      verifiedCommitSha: readiness?.verifiedCommitSha,
      sourceDigest: repo.source_digest,
      managedManifestPath: repo.managed_manifest_path,
      editableRoot: repo.editable_root,
      pagePathStrategy: repo.page_path_strategy,
      vercelProjectId: deployment.project_id,
      vercelDeploymentId: deployment.deployment_id,
      deploymentUrl: deployment.deployment_url,
      contractId: contract.contract_id,
      contractDigest: contract.integrity.payload_digest,
      ...(readiness ? { verifiedAt: readiness.verifiedAt } : {}),
    },
  };
}

/** The passing probes, in the shape the acknowledgement carries. */
function ackProbes(probes: MaintenanceProbe[]): SeoBotProbe[] {
  return probes
    .filter((probe) => probe.ok)
    .map((probe) => ({
      name: probe.name,
      ok: true as const,
      ...(probe.detail === undefined ? {} : { detail: probe.detail }),
    }));
}

interface ExistingClient {
  id: string;
  domain: string;
  active: boolean;
  config: Record<string, unknown>;
  posthogProjectId?: string | null;
}

/** Columns a registration is decided on. */
const existingColumns = () => ({
  id: schema.clients.id,
  domain: schema.clients.domain,
  active: schema.clients.active,
  config: schema.clients.config,
  posthogProjectId: schema.clients.posthogProjectId,
});

const asExisting = (
  row: Pick<
    typeof schema.clients.$inferSelect,
    "id" | "domain" | "active" | "config" | "posthogProjectId"
  >,
): ExistingClient => ({
  id: row.id,
  domain: row.domain,
  active: row.active === true,
  config: asRecord(row.config) ?? {},
  posthogProjectId: row.posthogProjectId,
});

/** The row a handoff registers. */
interface Site {
  /** The site's row; absent when this handoff adds one. */
  existing?: ExistingClient;
  /** The row's address once this handoff is stored. */
  domain: string;
  /** The provisional address this handoff moves the row away from. */
  movedFrom?: string;
}

/** What a write is guarded by: which row, at which address, recording what. */
const rowDecidedOn = ({ existing }: Site) =>
  existing && [existing.id, existing.domain, ...decidedAgainst(existing.config)];

/** The one item of a list, or nothing when there are none or several. */
const only = <T>(items: readonly T[]): T | undefined => (items.length === 1 ? items[0] : undefined);

/**
 * Which row a handoff that names `named` is for.
 *
 * Rows are keyed on the domain, and a site can be released on a `*.vercel.app`
 * address before its real domain is attached. A second row for it would be
 * monitored, by paid jobs, beside the first, with the site's history left on the
 * old one. So the first production release that names the real domain moves the
 * row there, when exactly one active row can be that site: the same client, the
 * same repository and Vercel project, and still on a `*.vercel.app` address. One
 * repository can hold two sites; each has a Vercel project of its own.
 *
 * A handoff may also name a `*.vercel.app` address of a site whose row is on its
 * real domain: a late retry after the move, or a production release sent before
 * the domain served it. It is a handoff for that row, which keeps its real
 * address; a new row would be the same duplicate the other way round. A preview
 * never is one: it must not overwrite what is recorded of the live site. A
 * release older than the row's own production release is answered as superseded.
 */
async function siteFor(contract: WebsiteFactoryHandoffV3, named: string): Promise<Site> {
  const [row] = await getDb()
    .select(existingColumns())
    .from(schema.clients)
    .where(eq(schema.clients.domain, named))
    .limit(1);
  if (row) return { existing: asExisting(row), domain: named };

  const provisional = isProvisionalHost(named);
  if (!provisional && contract.release?.target !== "production") return { domain: named };

  const rows = await getDb()
    .select(existingColumns())
    .from(schema.clients)
    .where(sql`${schema.clients.config} ->> 'canonicalClientId' = ${contract.client.id}`);
  const repository = contract.site.repository.full_name.toLowerCase();
  const ofRepository = rows.map(asExisting).filter(({ config }) => {
    const stored = asRecord(config.site_deployment);
    return (
      typeof stored?.websiteBotRepo === "string" &&
      stored.websiteBotRepo.toLowerCase() === repository &&
      // A row stored before the project was recorded is told by its repository.
      (stored.vercelProjectId ?? contract.site.deployment.project_id) ===
        contract.site.deployment.project_id
    );
  });

  if (provisional) {
    if (contract.release?.target === "preview") return { domain: named };
    const host = bareHost(named);
    const moved = only(
      ofRepository.filter(
        ({ config }) => host !== null && formerHosts(config[FORMER_ADDRESSES_KEY]).includes(host),
      ),
    );
    // A Vercel project is one site.
    const established =
      contract.release?.target === "production"
        ? only(
            ofRepository.filter(
              ({ active, domain, config }) =>
                active &&
                !isProvisionalHost(domain) &&
                asRecord(config.site_deployment)?.vercelProjectId ===
                  contract.site.deployment.project_id,
            ),
          )
        : undefined;
    const site = moved ?? established;
    return site ? { existing: site, domain: site.domain } : { domain: named };
  }
  const waiting = ofRepository.filter(({ active, domain }) => active && isProvisionalHost(domain));
  // A preview's row can stand beside the production one; only the latter records a release.
  const site =
    only(waiting) ??
    only(waiting.filter(({ config }) => asRecord(config.last_production_release) !== undefined));
  if (!site) return { domain: named };
  if (handoffRecency(contract, site.config) === "older") {
    // Newer than this release, but perhaps only a preview: then the site has no row yet.
    return asRecord(site.config.last_production_release)
      ? { existing: site, domain: site.domain }
      : { domain: named };
  }
  return { existing: site, domain: named, movedFrom: site.domain };
}

/** Whether an error, or what the query builder wrapped, is a unique-key violation. */
function isUniqueViolation(error: unknown): boolean {
  return [error, (error as { cause?: unknown } | null)?.cause].some(
    (item) => (item as { code?: unknown } | null | undefined)?.code === "23505",
  );
}

/** The verified registration a client row records: its handoff digest and when it was verified. */
function verifiedRegistration(
  config: Record<string, unknown> | undefined,
): { contractDigest: string; verifiedAt: string; probes: unknown } | undefined {
  const stored = asRecord(config?.website_factory_handoff);
  if (!stored) return undefined;
  const { contractDigest, verifiedAt, probes } = stored;
  if (typeof contractDigest !== "string" || typeof verifiedAt !== "string") return undefined;
  if (Number.isNaN(Date.parse(verifiedAt))) return undefined;
  return { contractDigest, verifiedAt, probes };
}

/**
 * How an incoming handoff relates in time to the one the client row records.
 *
 *  - `same`: the stored handoff is this one (same contract digest).
 *  - `newer`: emitted after the stored one, or there is nothing to compare
 *    with (no row, no stored handoff, or a legacy row without `emittedAt`).
 *  - `equal`: a different handoff carrying the stored one's `emitted_at`.
 *  - `older`: emitted before the stored one.
 */
type HandoffRecency = "same" | "newer" | "equal" | "older";

function handoffRecency(
  contract: WebsiteFactoryHandoffV3,
  config: Record<string, unknown> | undefined,
): HandoffRecency {
  const stored = asRecord(config?.website_factory_handoff);
  if (typeof stored?.contractDigest !== "string") return "newer";
  if (stored.contractDigest === contract.integrity.payload_digest) return "same";
  const storedAt = typeof stored.emittedAt === "string" ? Date.parse(stored.emittedAt) : Number.NaN;
  if (Number.isNaN(storedAt)) return "newer";
  // invalidEmittedAt has already refused a handoff whose emitted_at does not parse.
  const incomingAt = Date.parse(contract.emitted_at);
  if (incomingAt > storedAt) return "newer";
  return incomingAt === storedAt ? "equal" : "older";
}

/**
 * The acknowledgement already given for this exact handoff, rebuilt from the
 * client row. Only an active client whose stored verified registration carries
 * this handoff's digest and its probes qualifies; anything else (a legacy row
 * without stored probes, a deactivated client, a different release) returns
 * undefined and the registration runs in full. Nothing is invented: the probes
 * and the timestamp are the ones recorded when GitHub was actually probed, and
 * bot-interop validates the rebuilt acknowledgement.
 */
function recordedAcknowledgement(
  contract: WebsiteFactoryHandoffV3,
  existing: ExistingClient | undefined,
): SeoBotRegistrationAck | undefined {
  if (!existing?.active) return undefined;
  const verified = verifiedRegistration(existing.config);
  if (verified?.contractDigest !== contract.integrity.payload_digest) return undefined;
  if (!Array.isArray(verified.probes)) return undefined;
  const probes: SeoBotProbe[] = [];
  for (const item of verified.probes) {
    const probe = asRecord(item);
    if (!probe || typeof probe.name !== "string" || probe.ok !== true) return undefined;
    probes.push({
      name: probe.name,
      ok: true,
      ...(typeof probe.detail === "string" ? { detail: probe.detail } : {}),
    });
  }
  try {
    return buildSeoBotRegistrationAck(contract, probes, verified.verifiedAt);
  } catch {
    return undefined;
  }
}

/** Why a handoff's `emitted_at` cannot order releases, if it cannot. */
function invalidEmittedAt(emittedAt: unknown, now: Date): string | undefined {
  if (typeof emittedAt !== "string") return "emitted_at must be an ISO timestamp string";
  const at = Date.parse(emittedAt);
  if (Number.isNaN(at)) return "emitted_at must be an ISO timestamp";
  if (at - now.getTime() > EMITTED_AT_MAX_AHEAD_MS) {
    return `emitted_at is more than ${EMITTED_AT_MAX_AHEAD_MS / 60_000} minutes ahead of the server clock (${now.toISOString()})`;
  }
  return undefined;
}

/**
 * Why a release's `ready_at` cannot date a release, if it cannot. A time far ahead
 * would block every later release from becoming the last one, and its proposals
 * would wait for it before being measured.
 */
function invalidReadyAt(contract: WebsiteFactoryHandoffV3, now: Date): string | undefined {
  if (contract.release === undefined) return undefined;
  return Date.parse(contract.release.ready_at) - now.getTime() > READY_AT_MAX_AHEAD_MS
    ? `release.ready_at is more than ${READY_AT_MAX_AHEAD_MS / 60_000} minutes ahead of the server clock (${now.toISOString()})`
    : undefined;
}

/** Validates a handoff's site spec before anything is read; returns why it was refused. */
function invalidSiteSpec(contract: WebsiteFactoryHandoffV3): string | undefined {
  if (contract.discoverability_site_spec === undefined) return undefined;
  try {
    validateHandoffSiteSpec(contract.discoverability_site_spec);
    return undefined;
  } catch (error) {
    if (!(error instanceof SiteSpecUnavailableError)) throw error;
    return error.message;
  }
}

/** The discoverability config for a handoff whose site spec (if any) is valid. */
function discoverabilityForHandoff(
  contract: WebsiteFactoryHandoffV3,
  domain: string,
  existingConfig: Record<string, unknown> | undefined,
  newProductionRelease: boolean,
): HandoffDiscoverability {
  const existingBlock = existingConfig?.discoverability;
  const stored = asRecord(existingBlock);
  if (contract.discoverability_site_spec === undefined) {
    // Only a spec an earlier handoff stored is switched off; a hand-written
    // operator block is operator configuration and is left as it is.
    if (!stored || !("site_spec" in stored)) {
      return { config: { discoverability_site_spec_status: "site_spec_unavailable" } };
    }
    return {
      config: {
        discoverability_site_spec_status: "site_spec_unavailable",
        discoverability: {
          ...stored,
          capabilities: { ...asRecord(stored.capabilities), verify: false },
        },
      },
    };
  }
  const merged = discoverabilityFromHandoff(contract.discoverability_site_spec, existingBlock, {
    contractId: contract.contract_id,
    emittedAt: contract.emitted_at,
  });
  if (merged.change) {
    logger.info(
      { domain, contractId: contract.contract_id, ...merged.change },
      "Discoverability site spec changed by re-handoff",
    );
  }
  // A production release is checked once it is recorded: what was verified before
  // it says nothing about its pages (ADR-0029).
  const release = contract.integrity.payload_digest;
  // One that was planned and never queued stays due, whichever handoff planned it.
  const owed = pendingEnrollment(existingConfig).find(
    ({ job }) => job === VERIFY_DISCOVERABILITY_ENROLLMENT_JOB,
  );
  let verifyKey = owed?.key;
  if (newProductionRelease) verifyKey = release;
  else if (stored?.site_spec_digest !== merged.digest) verifyKey = merged.digest;
  return {
    config: { discoverability_site_spec_status: "provided", discoverability: merged.block },
    siteSpec: { origin: merged.origin, digest: merged.digest },
    ...(verifyKey ? { verifyKey } : {}),
  };
}

/** What a handoff can be answered from the stored row alone, before any probe. */
type RecordAnswer =
  | { status: 409; body: Record<string, unknown> }
  | {
      status: 201;
      body: SeoBotRegistrationAck;
      /** Baselines the acknowledged registration planned and never queued. */
      owed: PlannedJob[];
    };

/**
 * The answer the stored row already gives this handoff, or undefined when it
 * has to be registered. Decided before the maintenance probe, and again when
 * the row turns out to have changed while GitHub was being probed.
 */
function answerFromRecord(
  contract: WebsiteFactoryHandoffV3,
  domain: string,
  existing: ExistingClient | undefined,
): RecordAnswer | undefined {
  if (!existing) return undefined;
  const log = { clientId: existing.id, domain, contractId: contract.contract_id };

  // The row is keyed on the domain. A different canonical client is not a new
  // release of this site, and storing it would hand one client's memory and
  // reports to another. A row with no canonical client (added by an operator)
  // is claimed by its first handoff.
  const owner = existing.config.canonicalClientId;
  if (typeof owner === "string" && owner !== "" && owner !== contract.client.id) {
    logger.error(
      { ...log, storedClientId: owner, incomingClientId: contract.client.id },
      "Handoff refused: the domain is registered to another client",
    );
    return {
      status: 409,
      body: { registered: false, error: "domain registered to another client" },
    };
  }

  // A repeat of a handoff already verified and acknowledged: the same
  // acknowledgement, with no GitHub probe. The branch head may have moved on
  // since; that does not unverify this release.
  const recorded = recordedAcknowledgement(contract, existing);
  if (recorded) {
    const owed = pendingEnrollment(existing.config);
    logger.info(
      { ...log, owedJobs: owed.map(({ job }) => job) },
      "Handoff already registered and verified; acknowledgement repeated",
    );
    return { status: 201, body: recorded, owed };
  }

  // A handoff emitted before the stored one (a different release) is
  // superseded: nothing stored, nothing queued. Acknowledging it would claim a
  // registration for a revision surveillance does not follow. A different
  // handoff carrying the stored one's emitted_at is not refused here.
  if (handoffRecency(contract, existing.config) === "older") {
    const storedContractId = asRecord(existing.config.website_factory_handoff)?.contractId;
    logger.warn(
      { ...log, storedContractId },
      "Handoff superseded by a newer registration; nothing stored or queued",
    );
    return {
      status: 409,
      body: {
        registered: false,
        superseded: true,
        error: "handoff superseded by a newer registration",
        clientId: existing.id,
        ...(typeof storedContractId === "string" ? { stored_contract_id: storedContractId } : {}),
      },
    };
  }
  return undefined;
}

/**
 * The maintenance probe's outcome. It is information: it selects the response
 * and is stored, but a valid handoff activates surveillance either way.
 */
type MaintenanceOutcome =
  | { readiness: MaintenanceReadinessResult; failure?: undefined }
  | { readiness?: undefined; failure: MaintenanceReadinessError };

async function probeMaintenance(
  contract: WebsiteFactoryHandoffV3,
  deps: RegisterClientRouteDeps,
): Promise<MaintenanceOutcome> {
  try {
    return { readiness: await verifyMaintenanceReadiness(contract, deps) };
  } catch (error) {
    if (!(error instanceof MaintenanceReadinessError)) throw error;
    return { failure: error };
  }
}

/** What the client row records about the last maintenance probe. */
function maintenanceRecord(
  contract: WebsiteFactoryHandoffV3,
  { readiness, failure }: MaintenanceOutcome,
  now: Date,
) {
  const contractDigest = contract.integrity.payload_digest;
  return readiness
    ? { ready: true, contractDigest, checkedAt: readiness.verifiedAt }
    : {
        ready: false,
        contractDigest,
        contractId: contract.contract_id,
        checkedAt: now.toISOString(),
        code: failure.code,
        probes: failure.probes,
      };
}

interface StoredRegistration {
  clientId: string;
  config: Record<string, unknown>;
  plan: PlannedJob[];
  keptStoredRegistration: boolean;
  recency: HandoffRecency;
  /** One answer per proposal the handoff names; undefined when none was given. */
  improvements?: ImprovementResult[];
}

/**
 * Stores one registration, decided against `site`: an upsert on the domain, or,
 * for a site that moves to its real address, an update of its row. Returns
 * undefined, with nothing written, when the row no longer records what
 * `site.existing` does, or no longer has its address.
 *
 * A handoff that names proposals stores the client row and their release stamps in
 * one transaction: a site registered without its stamps, or a stamp without its
 * registration, would never be noticed.
 */
async function storeRegistration(
  contract: WebsiteFactoryHandoffV3,
  { domain, existing, movedFrom }: Site,
  outcome: MaintenanceOutcome,
  now: Date,
): Promise<StoredRegistration | undefined> {
  const { readiness } = outcome;
  const release = productionRelease(contract, existing?.config);
  const discoverability = discoverabilityForHandoff(
    contract,
    domain,
    existing?.config,
    release.record !== undefined,
  );
  const record = release.record && {
    ...release.record,
    recordedAt: now.toISOString(),
    ...(discoverability.siteSpec ? { siteSpec: discoverability.siteSpec } : {}),
  };
  const recency = handoffRecency(contract, existing?.config);

  // What a failed probe may replace is decided by recency, not by the probe:
  //  - a newer handoff is stored as a first registration with a failed
  //    probe would be: its site spec, keywords and release replace the
  //    stored ones, and `website_factory_handoff` / `site_deployment` are
  //    replaced whole, so the earlier handoff's `verifiedAt` and probes
  //    never stand beside a handoff they did not verify;
  //  - a different handoff with the stored `emitted_at` never overwrites
  //    the stored registration (an older one was refused already);
  //  - a repeat of the stored handoff does not unverify it.
  // In the kept cases only the failed attempt is recorded.
  const keepVerified =
    !readiness &&
    (recency === "equal" ||
      (recency === "same" && verifiedRegistration(existing?.config) !== undefined));

  // A paid baseline an earlier registration never queued is still owed. Its
  // free baselines are owed only while its release is the stored one: a newer
  // release queues its own.
  const plan = enrollmentPlan({
    contractDigest: contract.integrity.payload_digest,
    firstActivation: !existing?.active,
    verifyKey: keepVerified ? undefined : discoverability.verifyKey,
    carriedOver: pendingEnrollment(existing?.config).filter(
      ({ job }) =>
        keepVerified || (PAID_BASELINE_MONITORING_JOBS as readonly string[]).includes(job),
    ),
  });

  // Merged in whatever is kept: the probe's outcome, and the jobs planned but
  // not queued yet, stored before the first one is queued.
  const attempt = {
    maintenance_readiness: maintenanceRecord(contract, outcome, now),
    ...enrollmentRecord(plan),
    ...(movedFrom
      ? {
          [FORMER_ADDRESSES_KEY]: withFormerAddress(existing?.config[FORMER_ADDRESSES_KEY], {
            host: bareHost(movedFrom) ?? movedFrom,
            movedAt: now.toISOString(),
            contractId: contract.contract_id,
          }),
        }
      : {}),
  };
  const analytics = analyticsMapping(contract, existing?.posthogProjectId);
  // `config` is what a first insert stores. On conflict with a kept row
  // only the attempt record is merged in; otherwise the handoff's keys are.
  const config: Record<string, unknown> = {
    ...buildClientConfig(contract, discoverability.config, record, analytics, readiness),
    ...attempt,
  };
  const identity = {
    name: contract.client.name,
    industry: contract.client.industry,
    city: contract.client.city ?? null,
    state: contract.client.state ?? null,
    // The column holds one country. Several, or none declared, leave it as it is.
    ...(contract.geography?.countries.length === 1
      ? { country: contract.geography.countries[0] }
      : {}),
  };

  const projectId = contract.analytics?.project_id;

  const changes = {
    ...(keepVerified ? {} : identity),
    ...(projectId && !keepVerified
      ? {
          posthogProjectId: sql`coalesce(nullif(btrim(${schema.clients.posthogProjectId}), ''), ${projectId})`,
        }
      : {}),
    active: true,
    updatedAt: new Date(),
  };
  const mergedWith = (entries: Record<string, unknown>) =>
    sql`${schema.clients.config} || ${JSON.stringify(entries)}::jsonb`;

  const move = (db: Pick<ReturnType<typeof getDb>, "update">, id: string, from: string) =>
    db
      .update(schema.clients)
      .set({ ...changes, domain, config: mergedWith(keepVerified ? attempt : config) })
      .where(
        and(
          eq(schema.clients.id, id),
          eq(schema.clients.domain, from),
          eq(schema.clients.active, true),
          storedDecisionIs(existing?.config),
        ),
      )
      .returning();
  const upsert = (db: Pick<ReturnType<typeof getDb>, "insert">) =>
    db
      .insert(schema.clients)
      .values({
        // The row's own id: if the row has moved to another address since it was
        // read, the insert fails on the key instead of adding the site again.
        ...(existing ? { id: existing.id } : {}),
        ...identity,
        domain,
        config,
        active: true,
        ...(projectId ? { posthogProjectId: projectId } : {}),
      })
      .onConflictDoUpdate({
        target: schema.clients.domain,
        set: { ...changes, config: keepVerified ? mergedWith(attempt) : mergedConfig() },
        setWhere: storedDecisionIs(existing?.config),
      })
      .returning();
  const write = (db: Pick<ReturnType<typeof getDb>, "insert" | "update">) =>
    existing && movedFrom ? move(db, existing.id, movedFrom) : upsert(db);

  // A different handoff with the stored one's `emitted_at` has no order against
  // it, so nothing says which of the two is live: it stamps nothing.
  const names = contract.improvement_refs !== undefined && recency !== "equal";
  const store = async () => {
    if (!names) return { client: (await write(getDb()))[0], improvements: undefined };
    return getDb().transaction(async (tx) => {
      const [row] = await write(tx);
      if (!row?.id) return { client: undefined, improvements: undefined };
      const formerAddresses = asRecord(row.config)?.[FORMER_ADDRESSES_KEY];
      return {
        client: row,
        improvements: await stampImprovements(
          tx,
          contract,
          { id: row.id, domain, formerAddresses },
          release.comparison,
        ),
      };
    });
  };
  const { client, improvements } = await store().catch((error: unknown) => {
    // Another registration took the address, or moved this row, in the meantime.
    if (existing && isUniqueViolation(error)) return { client: undefined, improvements: undefined };
    throw error;
  });
  if (!client?.id) return undefined;

  if (movedFrom) {
    logger.info(
      { clientId: client.id, from: movedFrom, to: domain, contractId: contract.contract_id },
      "Site moved from its provisional address to its real one; its row and history are kept",
    );
  }

  if (analytics === "conflict" && !keepVerified) {
    logger.warn(
      { clientId: client.id, domain, contractId: contract.contract_id },
      "The release sends analytics to another PostHog project than the one stored; the stored one is kept",
    );
  }
  return {
    clientId: client.id,
    config: asRecord(client.config) ?? {
      ...existing?.config,
      ...(keepVerified ? attempt : config),
    },
    plan,
    keptStoredRegistration: keepVerified,
    recency,
    ...(improvements ? { improvements } : {}),
  };
}

/**
 * Checks and stamps the proposals of a handoff the row already records, for a
 * repeat of it. Returns undefined, with nothing written, when the row records
 * another handoff or another last production release by now.
 */
async function repairStamps(
  contract: WebsiteFactoryHandoffV3,
  existing: ExistingClient,
): Promise<ImprovementResult[] | undefined> {
  const { comparison } = productionRelease(contract, existing.config);
  return getDb().transaction(async (tx) => {
    const [current] = await tx
      .select({ id: schema.clients.id })
      .from(schema.clients)
      .where(and(eq(schema.clients.id, existing.id), storedDecisionIs(existing.config)))
      .for("no key update");
    return current
      ? stampImprovements(
          tx,
          contract,
          {
            id: existing.id,
            domain: existing.domain,
            formerAddresses: existing.config[FORMER_ADDRESSES_KEY],
          },
          comparison,
        )
      : undefined;
  });
}

function logImprovements(
  clientId: string,
  contract: WebsiteFactoryHandoffV3,
  improvements: ImprovementResult[] | undefined,
): void {
  if (contract.improvement_refs === undefined) return;
  const log = { clientId, contractId: contract.contract_id };
  if (improvements) logger.info({ ...log, improvements }, "Named proposals checked");
  else
    logger.warn(
      log,
      "Named proposals not checked: another handoff has the same emitted_at; a repeat of this one checks them",
    );
}

/** Persists per-client LLM budgets (fail-open): only providers that keep per-client state take part. */
async function initLlmBudget(clientId: string): Promise<void> {
  try {
    await getLlmPort().initClient(clientId);
  } catch (error) {
    logger.warn(
      { clientId, error: error instanceof Error ? error.message : String(error) },
      "Client registered but LLM budget init failed",
    );
  }
}

/**
 * Queues planned jobs now rather than at each job's next cron slot, and takes
 * the queued ones off the row's pending list. Fail-open: what could not be
 * queued stays on the list for the next replay, and the cron fan-out covers the
 * active client meanwhile. Returns the names of the jobs queued.
 */
async function enrollAndSettle(
  input: MonitoringEnrollmentInput,
  enqueue: EnqueueMonitoringJob,
): Promise<string[]> {
  const { clientId } = input;
  const { queued, failed } = await enrollClientMonitoring(input, enqueue);
  if (failed.length > 0) {
    logger.warn(
      { clientId, failed },
      "Baseline monitoring enqueue failed; a replay of the handoff queues it again",
    );
  }
  try {
    await settleEnrollment(clientId, queued);
  } catch (error) {
    // The jobs are queued; a replay would queue them again under the same job ids.
    logger.warn(
      { clientId, error: error instanceof Error ? error.message : String(error) },
      "Baseline monitoring queued but not marked as queued",
    );
  }
  return queued.map(({ job }) => job);
}

export async function registerClientRoutes(
  app: FastifyInstance,
  deps: RegisterClientRouteDeps = {},
): Promise<void> {
  // global: false — only routes that declare config.rateLimit are limited here.
  await app.register(rateLimit, { global: false });
  app.post(
    "/api/clients/register",
    { config: { rateLimit: REGISTER_RATE_LIMIT } },
    async (request, reply) => {
      const env = deps.env ?? process.env;
      const expectedKey = env.SEO_BOT_API_KEY;
      // Fail closed the way the build-intelligence machine surface does
      // (src/api/security.ts): an unset key is a 401, not a 503.
      if (!expectedKey) {
        logger.error("No SEO_BOT_API_KEY machine key configured; registration is locked");
        return reply
          .status(401)
          .send({ registered: false, error: "authentication not configured" });
      }
      const token = bearerToken(request.headers.authorization);
      if (!token || !constantTimeEqual(token, expectedKey))
        return reply.status(401).send({ registered: false, error: "unauthorized" });

      let contract: WebsiteFactoryHandoffV3;
      try {
        assertWebsiteFactoryHandoffV3(request.body);
        contract = request.body;
      } catch (error) {
        return reply.status(400).send(handoffRejection(error));
      }
      const now = deps.now ?? (() => new Date());
      const badEmittedAt = invalidEmittedAt(contract.emitted_at, now());
      if (badEmittedAt !== undefined) {
        return reply
          .status(400)
          .send({ registered: false, error: "invalid emitted_at", detail: badEmittedAt });
      }
      const badReadyAt = invalidReadyAt(contract, now());
      if (badReadyAt !== undefined) {
        return reply
          .status(400)
          .send({ registered: false, error: "invalid release.ready_at", detail: badReadyAt });
      }
      const idempotencyKey = request.headers["idempotency-key"];
      if (idempotencyKey && idempotencyKey !== contract.contract_id) {
        return reply
          .status(409)
          .send({ registered: false, error: "idempotency_key_contract_mismatch" });
      }

      const named = normalizeDomain(contract.client.domain);
      // Validated before any read or write: an invalid site spec refuses the whole registration.
      const invalid = invalidSiteSpec(contract);
      if (invalid !== undefined) {
        return reply.status(400).send({
          registered: false,
          error: "invalid discoverability_site_spec",
          detail: invalid,
        });
      }

      const enqueue = deps.enqueueJob ?? defaultEnqueue;
      let site = await siteFor(contract, named);
      let outcome: MaintenanceOutcome | undefined;
      let stored: StoredRegistration | undefined;
      for (let attempt = 1; ; attempt += 1) {
        const { existing, domain } = site;
        // A row that has yet to move cannot answer for the address it moves to.
        const answer = site.movedFrom ? undefined : answerFromRecord(contract, domain, existing);
        if (answer) {
          if (answer.status === 409 || !existing) {
            return reply.status(answer.status).send(answer.body);
          }
          let ack = answer.body;
          if (contract.improvement_refs) {
            const improvements = await repairStamps(contract, existing);
            if (!improvements) {
              // Another handoff was stored since the row was read: decide again.
              if (attempt >= MAX_WRITE_ATTEMPTS) {
                throw new Error("client registration kept changing while a repeat was answered");
              }
              site = await siteFor(contract, named);
              continue;
            }
            logImprovements(existing.id, contract, improvements);
            ack = buildSeoBotRegistrationAck(
              contract,
              ack.probes,
              ack.acknowledged_at,
              improvements,
            );
          }
          if (answer.owed.length > 0) {
            await initLlmBudget(existing.id);
            await enrollAndSettle(
              {
                clientId: existing.id,
                clientDomain: domain,
                clientConfig: existing.config,
                plan: answer.owed,
              },
              enqueue,
            );
          }
          return reply.status(answer.status).send(ack);
        }
        outcome ??= await probeMaintenance(contract, deps);
        stored = await storeRegistration(contract, site, outcome, now());
        if (stored) break;

        // Nothing was written. If another handoff or a withdrawal changed the row
        // since it was read, or which row this handoff is for, decide again against
        // what is stored now; otherwise the database did not return the row, and
        // nothing may claim an active client.
        const current = await siteFor(contract, named);
        if (isDeepStrictEqual(rowDecidedOn(current), rowDecidedOn(site))) {
          throw new Error("client registration upsert returned no row");
        }
        if (attempt >= MAX_WRITE_ATTEMPTS) {
          throw new Error("client registration lost every write to concurrent handoffs");
        }
        site = current;
      }
      const { domain } = site;
      const { clientId, improvements } = stored;
      logImprovements(clientId, contract, improvements);
      const { readiness, failure } = outcome;

      await initLlmBudget(clientId);
      const baselineJobsQueued = await enrollAndSettle(
        { clientId, clientDomain: domain, clientConfig: stored.config, plan: stored.plan },
        enqueue,
      );

      if (!readiness) {
        logger.warn(
          {
            clientId,
            domain,
            code: failure?.code,
            keptStoredRegistration: stored.keptStoredRegistration,
            recency: stored.recency,
            baselineJobsQueued,
          },
          "Maintenance readiness failed; client is active under surveillance, maintenance not ready",
        );
        return reply.status(202).send({
          registered: true,
          maintenance_ready: false,
          clientId,
          error: failure?.code,
          probes: failure?.probes ?? [],
          ...(improvements ? { improvements } : {}),
        });
      }

      const ack = buildSeoBotRegistrationAck(
        contract,
        ackProbes(readiness.probes),
        readiness.verifiedAt,
        improvements,
      );
      logger.info(
        {
          clientId,
          canonicalClientId: contract.client.id,
          domain,
          commit: readiness.verifiedCommitSha,
          baselineJobsQueued,
        },
        "Client registered with verified maintenance readiness",
      );
      return reply.status(201).send(ack);
    },
  );
}
