/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * AI-citation monitoring for discoverability (campaign 10, lane 2; ADR-0014).
 *
 * Observes, through the existing AnswerEngineObservationPort, whether an answer
 * engine cites the client's production origin, and flags citations that point
 * at another host the client owns (its apex/www twin or a declared alias). It spends
 * no LLM tokens: queries come from the client's declared `aeoQueries`, or its
 * target keywords, capped at DISCOVERABILITY_MAX_KEYWORDS. An unconfigured port
 * sends nothing. The job ships disabled.
 */

import type { Job } from "bullmq";
import { getConfig } from "../../core/config.js";
import { createModuleLogger } from "../../core/logger.js";
import { getNotificationService } from "../../services/notifications.js";
import { scheduledSpend } from "../../services/scheduled-dataforseo.js";
import { capabilityGate } from "../web-vitals/discoverability-job.js";
import { monitoringTargetFromClient } from "../web-vitals/discoverability-site-spec.js";
import { type AnswerEngineObservationPort, getAnswerEnginePort } from "./answer-engine-port.js";
import { bareHosts, isClientCitation } from "./citation-attribution.js";
import { citationQuerySet } from "./citation-queries.js";

const logger = createModuleLogger("discoverability-aeo");

export const CITATION_MONITOR_JOB = "aeo:discoverability-citation-monitor";

/** Where the client is cited for one query: on its production origin, or elsewhere of its own. */
export interface OriginCitationObservation {
  query: string;
  citedProductionOrigin: boolean;
  offOriginCitations: string[];
}

export type CitationMonitorResult =
  | { status: "not_configured"; engine: string }
  | {
      status: "observed";
      engine: string;
      origin: string;
      observations: OriginCitationObservation[];
      /** Queries the engine's citations could not be read for. They claim nothing. */
      unobserved?: Array<{ query: string; reason: string }>;
    };

export async function monitorAiCitations(
  productionOrigin: string,
  queries: string[],
  maxQueries: number,
  port: AnswerEngineObservationPort,
  hostAliases: string[] = [],
): Promise<CitationMonitorResult> {
  if (!port.isConfigured()) return { status: "not_configured", engine: port.engine };
  const origin = new URL(productionOrigin);
  const ownHosts = bareHosts([productionOrigin, ...hostAliases]);
  const observations: OriginCitationObservation[] = [];
  const unobserved: Array<{ query: string; reason: string }> = [];
  for (const query of queries.slice(0, maxQueries)) {
    let citations: string[];
    try {
      ({ citations } = await port.observe(query));
    } catch (error: unknown) {
      unobserved.push({ query, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const own = citations.filter((citation) => isClientCitation(citation, ownHosts));
    const onOrigin = (citation: string) => new URL(citation).origin === origin.origin;
    observations.push({
      query,
      citedProductionOrigin: own.some(onOrigin),
      offOriginCitations: own.filter((citation) => !onOrigin(citation)),
    });
  }
  return {
    status: "observed",
    engine: port.engine,
    origin: origin.origin,
    observations,
    ...(unobserved.length > 0 ? { unobserved } : {}),
  };
}

async function citationMonitor(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId || !capabilityGate(job.data, "citation_monitor")) return;
  const site = monitoringTargetFromClient(clientDomain, clientConfig);
  const result = await monitorAiCitations(
    site.productionOrigin,
    citationQuerySet(clientConfig, undefined)?.queries.map(({ query }) => query) ?? [],
    getConfig().DISCOVERABILITY_MAX_KEYWORDS,
    getAnswerEnginePort("perplexity", scheduledSpend("perplexity", job.data, CITATION_MONITOR_JOB)),
    site.hostAliases,
  );
  logger.info({ clientId, status: result.status }, "AI citation origin check");
  if (result.status !== "observed") return;
  if (result.unobserved) {
    logger.error({ clientId, unobserved: result.unobserved }, "Queries left unobserved");
  }
  const offOrigin = result.observations.filter((o) => o.offOriginCitations.length > 0);
  if (offOrigin.length === 0) return;
  await getNotificationService().sendAlert({
    title: `AI citations point off the production origin: ${clientDomain}`,
    message: offOrigin.map((o) => `${o.query}: ${o.offOriginCitations.join(", ")}`).join("\n"),
    severity: "warning",
    clientDomain,
    module: "aeo-geo",
    data: { result },
  });
}

export function registerDiscoverabilityAeoHandlers(scheduler: {
  registerHandler: (name: string, handler: (job: Job) => Promise<void>) => void;
}): void {
  scheduler.registerHandler(CITATION_MONITOR_JOB, citationMonitor);
}
