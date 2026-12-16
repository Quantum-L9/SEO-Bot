/* L9_META
 * layer: api
 * role: canonical_website_handoff_ingress
 * status: active
 * version: 3.0.0
 */

import { timingSafeEqual } from "node:crypto";
import rateLimit from "@fastify/rate-limit";
import {
  assertWebsiteFactoryHandoffV3,
  buildSeoBotRegistrationAck,
  type WebsiteFactoryHandoffV3,
} from "@quantum-l9/bot-interop";
import { eq, sql } from "drizzle-orm";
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
  type MaintenanceReadinessDeps,
  MaintenanceReadinessError,
  type MaintenanceReadinessResult,
  verifyMaintenanceReadiness,
} from "../../services/maintenance-readiness.js";
import { type EnqueueMonitoringJob, enrollClientMonitoring } from "./monitoring-enrollment.js";

const logger = createModuleLogger("api:register");

/**
 * The registration route's own limit: 10 handoffs per IP per minute, enforced by
 * @fastify/rate-limit on this route. It matches the strict tier of the app-wide
 * onRequest limiter in src/api/security.ts and does not replace it; this one
 * stays with the route wherever the route is mounted.
 */
export const REGISTER_RATE_LIMIT = { max: 10, timeWindow: 60_000 } as const;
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

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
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
 * The discoverability part of the client config. With a site spec the
 * client's `discoverability` block is replaced by the merged block (verify on);
 * without one nothing in it changes, verify stays off, and the client is
 * flagged `site_spec_unavailable`.
 */
type DiscoverabilityConfig =
  | { discoverability_site_spec_status: "provided"; discoverability: Record<string, unknown> }
  | { discoverability_site_spec_status: "site_spec_unavailable" };

function buildClientConfig(
  contract: WebsiteFactoryHandoffV3,
  discoverability: DiscoverabilityConfig,
  readiness?: MaintenanceReadinessResult,
) {
  const repo = contract.site.repository;
  const deployment = contract.site.deployment;
  return {
    ...discoverability,
    canonicalClientId: contract.client.id,
    targetKeywords: contract.seo.target_keywords.map((item) => ({
      keyword: item.keyword,
      priority: item.priority,
    })),
    competitorUrls: contract.seo.competitor_urls,
    vercelUrl: deployment.deployment_url,
    industry: contract.client.industry,
    city: contract.client.city,
    state: contract.client.state,
    website_factory_handoff: {
      protocol: contract.protocol,
      schemaVersion: contract.schema_version,
      contractId: contract.contract_id,
      receiptId: contract.proof.receipt_id,
      sourceDigest: contract.proof.source_digest,
      distDigest: contract.proof.dist_digest,
      contractDigest: contract.integrity.payload_digest,
      emittedAt: contract.emitted_at,
      ...(readiness ? { verifiedAt: readiness.verifiedAt } : {}),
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

/** The client's stored discoverability block, read only when a handoff carries a site spec. */
async function existingDiscoverability(domain: string): Promise<unknown> {
  const [row] = await getDb()
    .select({ config: schema.clients.config })
    .from(schema.clients)
    .where(eq(schema.clients.domain, domain))
    .limit(1);
  const config = row?.config as Record<string, unknown> | null | undefined;
  return config?.discoverability;
}

/** The discoverability config for a handoff, or why its site spec was refused. */
async function discoverabilityForHandoff(
  contract: WebsiteFactoryHandoffV3,
  domain: string,
): Promise<DiscoverabilityConfig | { invalid_site_spec: string }> {
  if (contract.discoverability_site_spec === undefined) {
    return { discoverability_site_spec_status: "site_spec_unavailable" };
  }
  // Validate before reading anything: an invalid spec touches no table.
  try {
    validateHandoffSiteSpec(contract.discoverability_site_spec);
  } catch (error) {
    if (!(error instanceof SiteSpecUnavailableError)) throw error;
    return { invalid_site_spec: error.message };
  }
  const merged = discoverabilityFromHandoff(
    contract.discoverability_site_spec,
    await existingDiscoverability(domain),
    { contractId: contract.contract_id, emittedAt: contract.emitted_at },
  );
  if (merged.change) {
    logger.info(
      { domain, contractId: contract.contract_id, ...merged.change },
      "Discoverability site spec changed by re-handoff",
    );
  }
  return { discoverability_site_spec_status: "provided", discoverability: merged.block };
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
      if (!expectedKey)
        return reply.status(503).send({ registered: false, error: "registration not configured" });
      const token = bearerToken(request.headers.authorization);
      if (!token || !safeEqual(token, expectedKey))
        return reply.status(401).send({ registered: false, error: "unauthorized" });

      let contract: WebsiteFactoryHandoffV3;
      try {
        assertWebsiteFactoryHandoffV3(request.body);
        contract = request.body;
      } catch (error) {
        return reply.status(400).send(handoffRejection(error));
      }
      const idempotencyKey = request.headers["idempotency-key"];
      if (idempotencyKey && idempotencyKey !== contract.contract_id) {
        return reply
          .status(409)
          .send({ registered: false, error: "idempotency_key_contract_mismatch" });
      }

      const domain = normalizeDomain(contract.client.domain);
      // Validated before any write: an invalid site spec refuses the whole registration.
      const discoverability = await discoverabilityForHandoff(contract, domain);
      if ("invalid_site_spec" in discoverability) {
        return reply.status(400).send({
          registered: false,
          error: "invalid discoverability_site_spec",
          detail: discoverability.invalid_site_spec,
        });
      }
      let readiness: MaintenanceReadinessResult;
      try {
        readiness = await verifyMaintenanceReadiness(contract, deps);
      } catch (error) {
        if (!(error instanceof MaintenanceReadinessError)) throw error;
        const config = buildClientConfig(contract, discoverability);
        const [client] = await getDb()
          .insert(schema.clients)
          .values({
            name: contract.client.name,
            domain,
            industry: contract.client.industry,
            city: contract.client.city ?? null,
            state: contract.client.state ?? null,
            config,
            active: false,
          })
          .onConflictDoUpdate({
            target: schema.clients.domain,
            set: {
              name: contract.client.name,
              industry: contract.client.industry,
              city: contract.client.city ?? null,
              state: contract.client.state ?? null,
              config: mergedConfig(),
              active: false,
              updatedAt: new Date(),
            },
          })
          .returning();
        logger.warn(
          { clientId: client.id, domain, code: error.code },
          "Maintenance readiness failed; client remains inactive",
        );
        return reply.status(202).send({
          registered: true,
          maintenance_ready: false,
          clientId: client.id,
          error: error.code,
          probes: error.probes,
        });
      }

      const config = buildClientConfig(contract, discoverability, readiness);
      const [client] = await getDb()
        .insert(schema.clients)
        .values({
          name: contract.client.name,
          domain,
          industry: contract.client.industry,
          city: contract.client.city ?? null,
          state: contract.client.state ?? null,
          config,
          active: true,
        })
        .onConflictDoUpdate({
          target: schema.clients.domain,
          set: {
            name: contract.client.name,
            industry: contract.client.industry,
            city: contract.client.city ?? null,
            state: contract.client.state ?? null,
            config: mergedConfig(),
            active: true,
            updatedAt: new Date(),
          },
        })
        .returning();

      // Persist per-client LLM budgets at registration (fail-open on budget init).
      // Only providers that keep per-client state and are configured take part.
      try {
        await getLlmPort().initClient(client.id);
      } catch (error) {
        logger.warn(
          { clientId: client.id, error: error instanceof Error ? error.message : String(error) },
          "Client registered but LLM budget init failed",
        );
      }

      // Start monitoring now rather than at each job's next cron slot.
      const enrollment = await enrollClientMonitoring(
        {
          clientId: client.id,
          clientDomain: domain,
          clientConfig: (client.config as Record<string, unknown> | undefined) ?? config,
          contractDigest: contract.integrity.payload_digest,
        },
        deps.enqueueJob ?? defaultEnqueue,
      );
      if (enrollment.failed.length > 0) {
        logger.warn(
          { clientId: client.id, failed: enrollment.failed },
          "Baseline monitoring enqueue failed; cron fan-out still covers the active client",
        );
      }

      const ack = buildSeoBotRegistrationAck(
        contract,
        readiness.probes
          .filter((probe) => probe.ok)
          .map((probe) => ({ name: probe.name, ok: true as const, detail: probe.detail })),
        readiness.verifiedAt,
      );
      logger.info(
        {
          clientId: client.id,
          canonicalClientId: contract.client.id,
          domain,
          commit: readiness.verifiedCommitSha,
          baselineJobsQueued: enrollment.queued.map((item) => item.job),
        },
        "Client registered with verified maintenance readiness",
      );
      return reply.status(201).send(ack);
    },
  );
}
