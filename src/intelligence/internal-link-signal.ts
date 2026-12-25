/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Internal Link Signal (ADR-0016, ADR-0024)
 *
 * One signal per link fault, read from the last live link graph
 * (`src/modules/web-vitals/link-graph-store.ts`).
 *
 * The entity is the page to EDIT, not the page that lacks a link. A proposal
 * names its entity as the page, and a release counts as having shipped it only
 * when that page changed (`src/api/clients/improvement-stamps.ts`).
 *
 * The identity is the FAULT. Another page may become the better place for the
 * same missing link, and that must not propose it twice; a second fault on the
 * same page must not hide behind the first.
 *
 * The evidence holds paths, statuses and reasons only. No words, query or
 * fragment of a link on the live site travels into a proposal.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { sql } from "drizzle-orm";
import type { LinkEdit, MissingLink } from "../modules/web-vitals/internal-link-graph.js";
import { LINK_GRAPH_JOB } from "../modules/web-vitals/link-graph-store.js";
import type { SignalExtractor } from "./signal-extractor.js";
import { normalizePageKey, type SignalCandidate, signalFingerprint } from "./types.js";

const MISSING: Readonly<Record<MissingLink, string>> = {
  no_content_link: "no other page links to it from its content",
  unreachable: "no path of content links leads to it from the home page",
  too_deep: "it is too many clicks from the home page",
};

/** A path as a proposal may quote it: encoded, and not longer than a real one. */
const PATH = /^\/[\w\-./~%!$&'()*+,;=:@]{0,300}$/;

/** The edit a stored value describes, or null when it is not one. */
function linkEditFrom(value: unknown): LinkEdit | null {
  const { fault, to, status, shared_by } = (value ?? {}) as Record<string, unknown>;
  if (typeof to !== "string" || !PATH.test(to)) return null;
  if (fault === "dead_link")
    return typeof status === "number" && typeof shared_by === "number"
      ? { fault, to, status, shared_by }
      : null;
  return typeof fault === "string" && Object.hasOwn(MISSING, fault)
    ? { fault: fault as MissingLink, to }
    : null;
}

/** The edit a signal asks for, in words an operator can act on. */
export function describeLinkEdit(evidence: Readonly<Record<string, unknown>>): string {
  const edit = linkEditFrom(evidence.edit);
  if (!edit) return "review the internal links";
  if (edit.fault !== "dead_link") return `add a link to ${edit.to} (${MISSING[edit.fault]})`;
  const where =
    edit.shared_by > 0 ? ` in the header, footer or menu of ${edit.shared_by} page(s)` : "";
  return `repair the link to ${edit.to}${where} (it answers ${edit.status})`;
}

export const internalLinkExtractor: SignalExtractor = {
  signalType: "internal_link_gap",
  description: "A page nothing links to, or too deep in the site, and links to dead pages.",
  // Only the newest graph counts, and only when it read every page, is recent and is
  // newer than the last release: an older one shows links that release may have changed.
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
           edit,
           latest.metadata ->> 'checkedAt' AS checked_at
    FROM latest
    CROSS JOIN LATERAL jsonb_array_elements(latest.metadata #> '{graph,repairs}') AS repair
    CROSS JOIN LATERAL jsonb_array_elements(repair -> 'edits') AS edit
    WHERE latest.started_at >= now() - interval '7 days'
      AND latest.metadata #>> '{graph,complete}' = 'true'
      AND NOT EXISTS (
        SELECT 1 FROM clients
        WHERE id = ${clientId}::uuid
          AND (config #>> '{last_production_release,readyAt}')::timestamptz > latest.started_at
      )
    LIMIT 100
  `,
  mapRow: (row, clientId): SignalCandidate | null => {
    const page = typeof row.page === "string" ? normalizePageKey(row.page) : null;
    const edit = linkEditFrom(row.edit);
    if (!page || !edit) return null;
    const dead = edit.fault === "dead_link";
    // A dead link in the copy is a fault of that page; every other fault is one for the site.
    const fault =
      dead && edit.shared_by === 0
        ? `dead:${edit.to} on ${page}`
        : `${dead ? "dead" : "link"}:${edit.to}`;
    return {
      clientId,
      signalType: "internal_link_gap",
      entityType: "page",
      entityId: page,
      severity: edit.fault === "no_content_link" ? "high" : "medium",
      // Read from the page itself, not inferred.
      confidence: 0.95,
      evidence: {
        page_path: page,
        edit,
        checked_at: typeof row.checked_at === "string" ? row.checked_at : null,
      },
      fingerprint: signalFingerprint(clientId, "internal_link_gap", fault),
      // Its own group: links are repaired whatever else is wrong with the page.
      groupKey: `links:${fault}`,
    };
  },
};
