/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Job wiring for the post-deploy discoverability verifier
 * (`vitals:verify-discoverability`). Per client: load the shared contract,
 * verify the live production origin, and route every finding through the
 * existing notification path. A contract that cannot be loaded is itself a
 * critical finding: the verifier fails closed and is never silent.
 */

import type { Job } from "bullmq";
import { z } from "zod";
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
  type DiscoverabilityReport,
  type SiteDeclaration,
  type VerifierDeps,
  verifyDiscoverability,
} from "./discoverability-verifier.js";

const logger = createModuleLogger("discoverability");

export const VERIFY_DISCOVERABILITY_JOB = "vitals:verify-discoverability";

/** SEO-Bot's own id for the fail-closed outcome; it is not a contract rule. */
export const CONTRACT_UNAVAILABLE_RULE_ID = "SEO-BOT.DISCOVERABILITY.CONTRACT_UNAVAILABLE";

const declarationSchema = z
  .object({
    productionOrigin: z.string().url().optional(),
    publicPaths: z.array(z.string().startsWith("/")).default([]),
    privatePaths: z.array(z.string().startsWith("/")).default([]),
    noindexPaths: z.array(z.string().startsWith("/")).default([]),
    searchConsoleProperty: z.string().min(1).optional(),
    /** Other hosts that belong to this client (old domain, preview host); never inferred. */
    hostAliases: z.array(z.string().min(1)).default([]),
  })
  .default({});

export type ClientDiscoverabilityConfig = z.infer<typeof declarationSchema>;

/** Reads `clientConfig.discoverability` (JSONB) defensively; the origin defaults to https://<domain>. */
export function siteDeclarationFromClient(
  clientDomain: string,
  clientConfig: unknown,
): SiteDeclaration & { searchConsoleProperty?: string; hostAliases: string[] } {
  const block =
    typeof clientConfig === "object" && clientConfig !== null
      ? (clientConfig as Record<string, unknown>).discoverability
      : undefined;
  const parsed = declarationSchema.parse(block);
  return {
    productionOrigin: parsed.productionOrigin ?? `https://${clientDomain}`,
    publicPaths: parsed.publicPaths,
    privatePaths: parsed.privatePaths,
    noindexPaths: parsed.noindexPaths,
    searchConsoleProperty: parsed.searchConsoleProperty,
    hostAliases: parsed.hostAliases.map((h) => h.toLowerCase()),
  };
}

export type VerificationOutcome =
  | { status: "contract_unavailable"; reason: string }
  | { status: "verified"; report: DiscoverabilityReport; contract: DiscoverabilityContract };

export async function runDiscoverabilityVerification(
  site: SiteDeclaration,
  contractSource: string | undefined,
  deps: VerifierDeps & ContractLoaderDeps = {},
): Promise<VerificationOutcome> {
  let contract: DiscoverabilityContract;
  try {
    contract = await loadDiscoverabilityContract(contractSource, deps);
  } catch (error) {
    if (error instanceof DiscoverabilityContractUnavailableError) {
      return { status: "contract_unavailable", reason: error.message };
    }
    throw error;
  }
  return {
    status: "verified",
    report: await verifyDiscoverability(contract, site, deps),
    contract,
  };
}

function summarize(report: DiscoverabilityReport): string {
  const lines = report.findings
    .slice(0, 20)
    .map((f) => `[${f.ruleId}/${f.severity}] ${f.check} ${f.url}: ${f.evidence}`);
  const more = report.findings.length > 20 ? [`…and ${report.findings.length - 20} more`] : [];
  return [`${report.findings.length} finding(s) on ${report.origin}`, ...lines, ...more].join("\n");
}

/** Routes a verification outcome to the existing notification path. Silent only on a clean pass. */
export async function notifyVerificationOutcome(
  clientDomain: string,
  outcome: VerificationOutcome,
): Promise<void> {
  const notifications = getNotificationService();
  if (outcome.status === "contract_unavailable") {
    await notifications.sendAlert({
      title: `Discoverability verifier failed closed: ${clientDomain}`,
      message: outcome.reason,
      severity: "critical",
      clientDomain,
      module: "web-vitals",
      data: { ruleId: CONTRACT_UNAVAILABLE_RULE_ID, reason: outcome.reason },
    });
    return;
  }
  const { report } = outcome;
  if (report.findings.length === 0) return;
  await notifications.sendAlert({
    title: `Discoverability ${report.status === "fail" ? "violations" : "warnings"}: ${clientDomain}`,
    message: summarize(report),
    severity: report.status === "fail" ? "critical" : "warning",
    clientDomain,
    module: "web-vitals",
    data: { report },
  });
}

async function verifyClientDiscoverability(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId) return;
  const site = siteDeclarationFromClient(clientDomain, clientConfig);
  const outcome = await runDiscoverabilityVerification(
    site,
    getConfig().DISCOVERABILITY_CONTRACT_SOURCE,
  );
  const findings = outcome.status === "verified" ? outcome.report.findings.length : 1;
  logger.info(
    { clientId, origin: site.productionOrigin, status: outcome.status, findings },
    "Discoverability verified",
  );
  await notifyVerificationOutcome(clientDomain, outcome);
}

export function registerDiscoverabilityHandlers(scheduler: {
  registerHandler: (name: string, handler: (job: Job) => Promise<void>) => void;
}): void {
  scheduler.registerHandler(VERIFY_DISCOVERABILITY_JOB, verifyClientDiscoverability);
}
