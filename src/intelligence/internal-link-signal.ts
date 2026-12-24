/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Internal Link Signal (ADR-0016, ADR-0024)
 *
 * One signal per page whose links should change, read from the last live link
 * graph (`src/modules/web-vitals/link-graph-store.ts`).
 *
 * The entity is the page to EDIT, not the page that lacks a link. A proposal
 * names its entity as the page, and a release counts as having shipped it only
 * when that page changed (`src/api/clients/improvement-stamps.ts`).
 *
 * The evidence holds paths, statuses and reasons only. No anchor text or other
 * copy from the live site travels into a proposal.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { sql } from "drizzle-orm";
import { LINK_GRAPH_JOB } from "../modules/web-vitals/link-graph-store.js";
import type { SignalExtractor } from "./signal-extractor.js";
import { normalizePageKey, type SignalCandidate, signalFingerprint } from "./types.js";

const REASONS: Readonly<Record<string, string>> = {
  no_content_link: "no other page links to it from its content",
  unreachable: "no path of content links leads to it from the home page",
  too_deep: "it is more than three clicks from the home page",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

/** The edits one signal asks for, in words an operator can act on. */
export function linkEdits(evidence: Readonly<Record<string, unknown>>): string[] {
  return [
    ...list(evidence.add_links).map(
      (link) => `add a link to ${link.to} (${REASONS[String(link.reason)]})`,
    ),
    ...list(evidence.broken_links).map(
      (link) => `repair the link to ${link.href} (it answers ${link.status})`,
    ),
  ];
}

export const internalLinkExtractor: SignalExtractor = {
  signalType: "internal_link_gap",
  description: "Pages whose links leave another page unlinked, too deep, or point at a dead page.",
  // Only the newest graph counts, and only when every page was read and it is recent.
  query: (clientId) => sql`
    WITH latest AS (
      SELECT metadata, started_at
      FROM job_executions
      WHERE client_id = ${clientId}::uuid
        AND job_name = ${LINK_GRAPH_JOB}
      ORDER BY started_at DESC
      LIMIT 1
    )
    SELECT repair ->> 'page' AS page,
           repair -> 'add_links' AS add_links,
           repair -> 'broken_links' AS broken_links,
           latest.metadata ->> 'checkedAt' AS checked_at
    FROM latest
    CROSS JOIN LATERAL jsonb_array_elements(latest.metadata #> '{graph,repairs}') AS repair
    WHERE latest.started_at >= now() - interval '7 days'
      AND latest.metadata #>> '{graph,complete}' = 'true'
    LIMIT 100
  `,
  mapRow: (row, clientId): SignalCandidate | null => {
    const page = typeof row.page === "string" ? normalizePageKey(row.page) : null;
    const add = list(row.add_links).filter(
      (link) => typeof link.to === "string" && String(link.reason) in REASONS,
    );
    const broken = list(row.broken_links).filter(
      (link) => typeof link.href === "string" && typeof link.status === "number",
    );
    if (!page || add.length + broken.length === 0) return null;
    const orphan = add.some((link) => link.reason === "no_content_link");
    return {
      clientId,
      signalType: "internal_link_gap",
      entityType: "page",
      entityId: page,
      severity: orphan ? "high" : "medium",
      // Read from the page itself, not inferred.
      confidence: 0.95,
      evidence: {
        page_path: page,
        add_links: add.map(({ to, reason }) => ({ to, reason })),
        broken_links: broken.map(({ href, status }) => ({ href, status })),
        checked_at: typeof row.checked_at === "string" ? row.checked_at : null,
      },
      fingerprint: signalFingerprint(clientId, "internal_link_gap", page),
      // Its own group: links are repaired whatever else is wrong with the page.
      groupKey: `links:${page}`,
    };
  },
};
