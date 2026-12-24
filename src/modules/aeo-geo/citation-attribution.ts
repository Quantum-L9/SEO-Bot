/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Whose page an answer engine cited. One rule for every citation check:
 *
 *   - the client's own: the cited page's host IS one of the client's declared
 *     hosts (its domain, its site spec's origin and `aliases`, the addresses it
 *     moved from), with or without `www.`. Ownership is declared, never read out
 *     of a URL's text, so `client.com.evil.example`, `notclient.com` and
 *     `evil.example/?u=client.com` are not the client;
 *   - a competitor: a business this client was seen ranking against
 *     (`competitor_snapshots`) that is not a directory, publisher, social network,
 *     marketplace or other non-competing property (domain-classification.ts);
 *   - anything else is recorded in the run's evidence and claims nothing.
 *
 * Everything here is deterministic and pure; index.ts does the I/O.
 */

import { classifyDomain } from "../../build-intelligence/domain-classification.js";
import { bareHost, FORMER_ADDRESSES_KEY, formerHosts } from "../../services/client-host.js";
import { monitoringTargetFromClient } from "../web-vitals/discoverability-site-spec.js";
import type { AnswerEngineObservation } from "./answer-engine-port.js";

/** The hosts a client declares as its own, bare (no `www.`). */
export function clientHosts(clientDomain: string, clientConfig: unknown): ReadonlySet<string> {
  const target = monitoringTargetFromClient(clientDomain, clientConfig);
  const former = (clientConfig as Record<string, unknown> | null | undefined)?.[
    FORMER_ADDRESSES_KEY
  ];
  return bareHosts([
    clientDomain,
    target.productionOrigin,
    ...target.hostAliases,
    ...formerHosts(former),
  ]);
}

export function bareHosts(domains: readonly string[]): ReadonlySet<string> {
  return new Set(domains.map(bareHost).filter((host): host is string => host !== null));
}

/** The bare host of a cited page, or null when the citation is no web page's address. */
function citedHost(citation: string): string | null {
  try {
    const url = new URL(citation);
    const web = url.protocol === "https:" || url.protocol === "http:";
    // Another port is another site.
    return web && url.port === "" ? bareHost(url.hostname) : null;
  } catch {
    return null;
  }
}

/** Whether a cited page is on one of the client's own hosts. */
export function isClientCitation(citation: string, hosts: ReadonlySet<string>): boolean {
  const host = citedHost(citation);
  return host !== null && hosts.has(host);
}

/** Why a cited source is what it is. Only `client` and `competitor` are ever claimed. */
export type CitedSourceKind =
  | "client"
  | "competitor"
  /** Under the client's host, but not a host the client declares. */
  | "undeclared_subdomain"
  /** A property that competes with nobody: directory, publisher, social network, … */
  | "non_competitor"
  /** A host this client was never seen ranking against. */
  | "unverified"
  | "not_a_page";

export interface CitedSource {
  url: string;
  host: string | null;
  kind: CitedSourceKind;
}

export interface CitationParties {
  /** The client's own bare hosts (clientHosts). */
  readonly clientHosts: ReadonlySet<string>;
  /** Bare hosts this client was seen ranking against. */
  readonly rankedRivals: ReadonlySet<string>;
}

function classifySource(url: string, parties: CitationParties): CitedSource {
  const host = citedHost(url);
  const kind = ((): CitedSourceKind => {
    if (host === null) return "not_a_page";
    if (parties.clientHosts.has(host)) return "client";
    if ([...parties.clientHosts].some((own) => host.endsWith(`.${own}`)))
      return "undeclared_subdomain";
    if (classifyDomain(host) !== null) return "non_competitor";
    return parties.rankedRivals.has(host) ? "competitor" : "unverified";
  })();
  return { url, host, kind };
}

/* ── Citation observations ──────────────────────────────────────────────────── */

/**
 * One citation check. `unobserved` means the engine was not observed (error,
 * no API for the platform, a reply that shows no citations): it says nothing
 * about whether the client is cited, so it is never stored or counted as a
 * negative result.
 */
export type CitationObservation =
  | {
      status: "observed";
      platform: string;
      query: string;
      cited: boolean;
      citedUrl: string | null;
      /** The first cited competitor's host, never a URL. */
      competitorCited: string | null;
      /** Every source the answer cites, with what it was taken for. */
      sources: CitedSource[];
      /** Whether the engine returned a page of the client's, cited or not. */
      clientRetrieved: boolean;
      response: string;
      model: string | null;
      costUsd: number | null;
    }
  | { status: "unobserved"; platform: string; query: string; reason: string };

/** Classify an answer engine's citations for one client. */
export function classifyCitations(
  platform: string,
  query: string,
  parties: CitationParties,
  observation: AnswerEngineObservation,
): CitationObservation {
  const sources = observation.citations.map((url) => classifySource(url, parties));
  const own = sources.find((source) => source.kind === "client");
  return {
    status: "observed",
    platform,
    query,
    cited: own !== undefined,
    citedUrl: own?.url ?? null,
    competitorCited: sources.find((source) => source.kind === "competitor")?.host ?? null,
    sources,
    clientRetrieved: [...observation.citations, ...(observation.retrieved ?? [])].some((url) =>
      isClientCitation(url, parties.clientHosts),
    ),
    response: observation.content.slice(0, 500),
    model: observation.model ?? null,
    costUsd: observation.costUsd ?? null,
  };
}

/** Totals of a citation run: unobserved checks are neither cited nor un-cited. */
export function citationTotals(observations: readonly CitationObservation[]): {
  observedCount: number;
  citedCount: number;
  unobservedCount: number;
} {
  const observed = observations.filter((o) => o.status === "observed");
  return {
    observedCount: observed.length,
    citedCount: observed.filter((o) => o.status === "observed" && o.cited).length,
    unobservedCount: observations.length - observed.length,
  };
}

/** Fewest observed checks before an all-negative run raises a zero-citation alert. */
export const ZERO_CITATION_ALERT_MIN_OBSERVED = 3;

/** Whether a run is evidence that no checked query cites the client. */
export function isZeroCitationResult(totals: ReturnType<typeof citationTotals>): boolean {
  return totals.observedCount >= ZERO_CITATION_ALERT_MIN_OBSERVED && totals.citedCount === 0;
}
