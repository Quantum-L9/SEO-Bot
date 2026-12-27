/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Job wiring for the post-deploy discoverability verifier
 * (`vitals:verify-discoverability`). Per client: load the shared contract and
 * the client's site spec, verify the live production origin, and route every
 * finding through the existing notification path. A contract or site spec that
 * cannot be loaded is itself a critical finding: the verifier fails closed and
 * is never silent.
 */

import type { Job } from "bullmq";
import { getConfig } from "../../core/config.js";
import { createModuleLogger } from "../../core/logger.js";
import { getNotificationService } from "../../services/notifications.js";
import {
  type ContractLoaderDeps,
  type DiscoverabilityContract,
  DiscoverabilityContractUnavailableError,
  loadDiscoverabilityContract,
} from "./discoverability-contract.js";
import {
  capabilityEnabled,
  type DiscoverabilityCapability,
  type SiteSpec,
  SiteSpecUnavailableError,
  siteSpecFromClient,
} from "./discoverability-site-spec.js";
import {
  type DiscoverabilityReport,
  type VerifierDeps,
  verifyDiscoverability,
} from "./discoverability-verifier.js";
import {
  JobExecutionLandingEvidenceStore,
  type LandingEvidenceStore,
  recordLandingEvidence,
} from "./landing-evidence.js";
import {
  JobExecutionLinkGraphStore,
  type LinkGraphStore,
  recordLinkGraph,
} from "./link-graph-store.js";
import { type TransportDeps, type TransportReport, verifyTransport } from "./transport-checks.js";
import { JobExecutionTransportStateStore } from "./transport-state-store.js";

const logger = createModuleLogger("discoverability");

export const VERIFY_DISCOVERABILITY_JOB = "vitals:verify-discoverability";

/** SEO-Bot's own ids for the fail-closed outcomes; they are not contract checks. */
export const CONTRACT_UNAVAILABLE_ID = "seo-bot.discoverability.contract_unavailable";
export const SITE_SPEC_UNAVAILABLE_ID = "seo-bot.discoverability.site_spec_unavailable";

/**
 * Per-client activation gate. The scheduler fans every enabled job out to every
 * active client; each discoverability handler runs only for a client whose
 * `clientConfig.discoverability.capabilities[capability]` is true, and records
 * the skip otherwise.
 */
export function capabilityGate(
  data: { clientId?: string; clientConfig?: unknown },
  capability: DiscoverabilityCapability,
  log: { info: (obj: object, msg: string) => void } = logger,
): boolean {
  if (capabilityEnabled(data.clientConfig, capability)) return true;
  log.info(
    { clientId: data.clientId, capability, outcome: "skipped", reason: "capability_disabled" },
    "Discoverability capability not enabled for this client; skipped",
  );
  return false;
}

export type VerificationOutcome =
  | { status: "contract_unavailable"; reason: string }
  | { status: "site_spec_unavailable"; reason: string }
  | {
      status: "verified";
      report: DiscoverabilityReport;
      contract: DiscoverabilityContract;
      spec: SiteSpec;
    };

/** Loads the site spec and contract, then verifies. Never throws for an unavailable input. */
export async function runDiscoverabilityVerification(
  clientConfig: unknown,
  contractSource: string | undefined,
  deps: VerifierDeps & ContractLoaderDeps = {},
): Promise<VerificationOutcome> {
  let spec: SiteSpec;
  try {
    spec = siteSpecFromClient(clientConfig);
  } catch (error) {
    if (error instanceof SiteSpecUnavailableError) {
      return { status: "site_spec_unavailable", reason: error.message };
    }
    throw error;
  }
  let contract: DiscoverabilityContract;
  try {
    contract = await loadDiscoverabilityContract(contractSource, deps);
  } catch (error) {
    if (error instanceof DiscoverabilityContractUnavailableError) {
      return { status: "contract_unavailable", reason: error.message };
    }
    throw error;
  }
  const report = await verifyDiscoverability(contract, spec, deps);
  return { status: "verified", report, contract, spec };
}

function summarize(report: DiscoverabilityReport): string {
  const lines = report.findings
    .slice(0, 20)
    .map((f) => `[${f.checkId} ${f.status.toUpperCase()}] ${f.url}: ${f.detail}`);
  const more = report.findings.length > 20 ? [`…and ${report.findings.length - 20} more`] : [];
  const head = `${report.findings.length} finding(s) on ${report.origin} (contract ${report.contractVersion})`;
  return [head, ...lines, ...more].join("\n");
}

/** Routes a verification outcome to the existing notification path. Silent only on a clean pass. */
export async function notifyVerificationOutcome(
  clientDomain: string,
  outcome: VerificationOutcome,
): Promise<void> {
  const notifications = getNotificationService();
  if (outcome.status !== "verified") {
    const checkId =
      outcome.status === "contract_unavailable"
        ? CONTRACT_UNAVAILABLE_ID
        : SITE_SPEC_UNAVAILABLE_ID;
    await notifications.sendAlert({
      title: `Discoverability verifier failed closed: ${clientDomain}`,
      message: outcome.reason,
      severity: "critical",
      clientDomain,
      module: "web-vitals",
      data: { checkId, reason: outcome.reason },
    });
    return;
  }
  const { report } = outcome;
  if (report.status === "pass") return;
  await notifications.sendAlert({
    title: `Discoverability violations: ${clientDomain}`,
    message: summarize(report),
    severity: "critical",
    clientDomain,
    module: "web-vitals",
    data: { report },
  });
}

/**
 * Transport surveillance (F-012) for a client whose site spec parses. A client
 * without a valid spec gets no transport run: the spec-unavailable alert above
 * already failed closed for it.
 */
export async function runTransportVerification(
  clientConfig: unknown,
  deps: TransportDeps = {},
): Promise<TransportReport | null> {
  let spec: SiteSpec;
  try {
    spec = siteSpecFromClient(clientConfig);
  } catch (error) {
    if (error instanceof SiteSpecUnavailableError) return null;
    throw error;
  }
  return verifyTransport(spec, deps);
}

const ALERT_SEVERITY = { critical: "critical", warning: "warning", info: "info" } as const;

/**
 * Routes a run's advisories (transport warnings and records,
 * which fail nothing) to the existing notification path. Silent when there are
 * none; their failures already went out with the verification outcome.
 */
export async function notifyDiscoverabilityAdvisories(
  clientDomain: string,
  report: DiscoverabilityReport,
): Promise<void> {
  if (report.advisories.length === 0) return;
  const severity = report.advisories.some((a) => a.severity === "warning") ? "warning" : "info";
  const lines = report.advisories
    .slice(0, 20)
    .map((a) => `[${a.checkId} ${a.severity.toUpperCase()}] ${a.url}: ${a.detail}`);
  const more = report.advisories.length > 20 ? [`…and ${report.advisories.length - 20} more`] : [];
  await getNotificationService().sendAlert({
    title: `Discoverability advisories: ${clientDomain}`,
    message: [
      `${report.advisories.length} advisory result(s) on ${report.origin} (contract ${report.contractVersion})`,
      ...lines,
      ...more,
    ].join("\n"),
    severity,
    clientDomain,
    module: "web-vitals",
    data: { advisories: report.advisories, transport: report.transport },
  });
}

/** Routes transport findings to the existing notification path. Silent when there are none. */
export async function notifyTransportReport(
  clientDomain: string,
  report: TransportReport,
): Promise<void> {
  if (report.findings.length === 0 || !report.severity) return;
  const lines = report.findings
    .slice(0, 20)
    .map((f) => `[${f.checkId} ${f.status.toUpperCase()}] ${f.url}: ${f.detail}`);
  const more = report.findings.length > 20 ? [`…and ${report.findings.length - 20} more`] : [];
  await getNotificationService().sendAlert({
    title: `Transport security findings: ${clientDomain}`,
    message: [`${report.findings.length} finding(s) on ${report.origin}`, ...lines, ...more].join(
      "\n",
    ),
    severity: ALERT_SEVERITY[report.severity],
    clientDomain,
    module: "web-vitals",
    data: { report },
  });
}

/**
 * Keeps the run's link graph. A graph that cannot be stored costs one
 * observation; the verification outcome and its alerts still go out.
 */
export async function keepLinkGraph(
  clientId: string,
  report: DiscoverabilityReport,
  store: LinkGraphStore = new JobExecutionLinkGraphStore(),
): Promise<void> {
  const { linkGraph: graph } = report;
  try {
    const change = await recordLinkGraph(store, clientId, graph, report.checkedAt);
    logger.info(
      {
        clientId,
        complete: graph.complete,
        orphans: graph.orphans.length,
        repairs: graph.repairs.length,
        closed: change?.closed,
        opened: change?.opened,
      },
      "Internal links read",
    );
  } catch (error) {
    const err = error instanceof Error ? error.message : String(error);
    logger.error({ clientId, err }, "Internal link graph could not be stored");
  }
}

/**
 * Keeps what the run found on each page. As with the link graph, a verdict that cannot
 * be stored costs one observation: the page stays unverified until the next run.
 */
export async function keepLandingEvidence(
  check: Parameters<typeof recordLandingEvidence>[1],
  store: LandingEvidenceStore = new JobExecutionLandingEvidenceStore(),
): Promise<void> {
  const { clientId } = check;
  try {
    const outcome = await recordLandingEvidence(store, check);
    logger.info({ clientId, outcome }, "Landing page evidence");
  } catch (error) {
    const err = error instanceof Error ? error.message : String(error);
    logger.error({ clientId, err }, "Landing page evidence could not be stored");
  }
}

async function verifyClientDiscoverability(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId || !capabilityGate(job.data, "verify")) return;
  const config = getConfig();
  const stateStore = new JobExecutionTransportStateStore();
  const startedAt = new Date();
  const outcome = await runDiscoverabilityVerification(
    clientConfig,
    config.DISCOVERABILITY_CONTRACT_SOURCE,
    { transport: { clientId, stateStore } },
  );
  const findings = outcome.status === "verified" ? outcome.report.findings.length : 1;
  logger.info({ clientId, status: outcome.status, findings }, "Discoverability verified");
  await notifyVerificationOutcome(clientDomain, outcome);
  if (outcome.status === "verified") {
    await keepLinkGraph(clientId, outcome.report);
    await keepLandingEvidence({ clientId, clientConfig, startedAt, ...outcome });
  }

  // Contract 1.2.0 and later: the transport checks ran inside the verifier, under their
  // contract ids and the contract's thresholds; they are not run twice.
  if (outcome.status === "verified" && outcome.report.transport) {
    await notifyDiscoverabilityAdvisories(clientDomain, outcome.report);
    return;
  }
  // A contract without transport checks (1.1.0), or none loaded: the
  // standalone transport surveillance run (#213), with configured windows.
  const transport = await runTransportVerification(clientConfig, {
    clientId,
    stateStore,
    warnDays: config.DISCOVERABILITY_CERT_WARN_DAYS,
    criticalDays: config.DISCOVERABILITY_CERT_CRITICAL_DAYS,
  });
  if (!transport) return;
  logger.info(
    { clientId, status: transport.status, findings: transport.findings.length },
    "Transport security verified",
  );
  await notifyTransportReport(clientDomain, transport);
}

export function registerDiscoverabilityHandlers(scheduler: {
  registerHandler: (name: string, handler: (job: Job) => Promise<void>) => void;
}): void {
  scheduler.registerHandler(VERIFY_DISCOVERABILITY_JOB, verifyClientDiscoverability);
}
