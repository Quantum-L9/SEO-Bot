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
import { capabilityGate } from "../web-vitals/discoverability-job.js";
import { monitoringTargetFromClient } from "../web-vitals/discoverability-site-spec.js";
import { type AnswerEngineObservationPort, getAnswerEnginePort } from "./answer-engine-port.js";

const logger = createModuleLogger("discoverability-aeo");

export const CITATION_MONITOR_JOB = "aeo:discoverability-citation-monitor";

export interface CitationObservation {
  query: string;
  citedProductionOrigin: boolean;
  offOriginCitations: string[];
}

export type CitationMonitorResult =
  | { status: "not_configured"; engine: string }
  | { status: "observed"; engine: string; origin: string; observations: CitationObservation[] };

/**
 * Hosts that are the client's but not its production origin: the apex/www twin of
 * the production host plus the client's declared `host_aliases`. Ownership is
 * declared, never inferred from domain labels (a label heuristic misreads public
 * suffixes such as co.uk and shared hosts such as vercel.app).
 */
function clientAliasHosts(origin: URL, declaredAliases: string[]): Set<string> {
  const host = origin.hostname.toLowerCase();
  const twin = host.startsWith("www.") ? host.slice(4) : `www.${host}`;
  return new Set([twin, ...declaredAliases.map((h) => h.toLowerCase())]);
}

function classify(
  origin: URL,
  aliases: Set<string>,
  citation: string,
): "origin" | "off_origin" | "other" {
  let cited: URL;
  try {
    cited = new URL(citation);
  } catch {
    return "other";
  }
  if (cited.origin === origin.origin) return "origin";
  return aliases.has(cited.hostname.toLowerCase()) ? "off_origin" : "other";
}

export async function monitorAiCitations(
  productionOrigin: string,
  queries: string[],
  maxQueries: number,
  port: AnswerEngineObservationPort,
  hostAliases: string[] = [],
): Promise<CitationMonitorResult> {
  if (!port.isConfigured()) return { status: "not_configured", engine: port.engine };
  const origin = new URL(productionOrigin);
  const aliases = clientAliasHosts(origin, hostAliases);
  const observations: CitationObservation[] = [];
  for (const query of queries.slice(0, maxQueries)) {
    const { citations } = await port.observe(query);
    const classes = citations.map((c) => ({ c, kind: classify(origin, aliases, c) }));
    observations.push({
      query,
      citedProductionOrigin: classes.some((x) => x.kind === "origin"),
      offOriginCitations: classes.filter((x) => x.kind === "off_origin").map((x) => x.c),
    });
  }
  return { status: "observed", engine: port.engine, origin: origin.origin, observations };
}

function citationQueries(clientConfig: unknown): string[] {
  const cfg = (clientConfig ?? {}) as {
    aeoQueries?: unknown;
    targetKeywords?: Array<{ keyword?: unknown }>;
  };
  const declared = Array.isArray(cfg.aeoQueries) ? cfg.aeoQueries : [];
  const fromKeywords = Array.isArray(cfg.targetKeywords)
    ? cfg.targetKeywords.map((k) => k.keyword)
    : [];
  const source = declared.length > 0 ? declared : fromKeywords;
  return source.filter((q): q is string => typeof q === "string" && q.trim() !== "");
}

async function citationMonitor(job: Job): Promise<void> {
  const { clientId, clientDomain, clientConfig } = job.data;
  if (!clientId || !capabilityGate(job.data, "citation_monitor")) return;
  const site = monitoringTargetFromClient(clientDomain, clientConfig);
  const result = await monitorAiCitations(
    site.productionOrigin,
    citationQueries(clientConfig),
    getConfig().DISCOVERABILITY_MAX_KEYWORDS,
    getAnswerEnginePort("perplexity"),
    site.hostAliases,
  );
  logger.info({ clientId, status: result.status }, "AI citation origin check");
  if (result.status !== "observed") return;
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
