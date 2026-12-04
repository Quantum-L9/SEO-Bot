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

async function verifyClientDiscoverability(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId || !capabilityGate(job.data, "verify")) return;
  const outcome = await runDiscoverabilityVerification(
    clientConfig,
    getConfig().DISCOVERABILITY_CONTRACT_SOURCE,
  );
  const findings = outcome.status === "verified" ? outcome.report.findings.length : 1;
  logger.info({ clientId, status: outcome.status, findings }, "Discoverability verified");
  await notifyVerificationOutcome(clientDomain, outcome);
}

export function registerDiscoverabilityHandlers(scheduler: {
  registerHandler: (name: string, handler: (job: Job) => Promise<void>) => void;
}): void {
  scheduler.registerHandler(VERIFY_DISCOVERABILITY_JOB, verifyClientDiscoverability);
}
