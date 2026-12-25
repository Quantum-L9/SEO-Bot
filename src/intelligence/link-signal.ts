/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Missing Resource Signal (ADR-0016, ADR-0028)
 *
 * Several relevant sites link to competitors about a subject the client has no page on.
 * The remedy is a page worth linking to, not a mail.
 *
 * It is proposed as a draft with questions. What such a page says has to come from the
 * business: this knows which subjects editors link to and nothing about the client's
 * process, materials, figures or certificates, so it asks for those and states none.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { sql } from "drizzle-orm";
import { strangersText } from "../modules/link-building/prospect-qualification.js";
import type { SignalExtractor } from "./signal-extractor.js";
import { type SignalCandidate, signalFingerprint } from "./types.js";

/** One site's taste is not a subject. */
const MIN_SITES = 3;
const MIN_RELEVANCE = 0.5;

interface Example {
  readonly domain: string;
  readonly title: string;
}

function examplesFrom(value: unknown): Example[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): Example[] => {
    const { domain, title } = (item ?? {}) as Record<string, unknown>;
    return typeof domain === "string" && typeof title === "string" && title.trim() !== ""
      ? [
          {
            domain,
            title: strangersText(title.replace(/["\u201c\u201d]/g, " "), 120) ?? "",
          },
        ]
      : [];
  });
}

export const linkResourceExtractor: SignalExtractor = {
  signalType: "link_resource_gap",
  description: "Relevant sites link to competitors on a subject the client has no page about.",
  query: (clientId) => sql`
    SELECT count(*) AS sites, max(domain_rating) AS best_domain_rating,
           (jsonb_agg(jsonb_build_object('domain', referring_domain,
                                         'title', qualification ->> 'page_title')
                      ORDER BY relevance_score DESC, domain_rating DESC)) AS examples
    FROM link_prospects
    WHERE client_id = ${clientId}::uuid
      AND status = 'needs_resource'
      AND referring_domain IS NOT NULL
      AND relevance_score >= ${MIN_RELEVANCE}
  `,
  mapRow: (row, clientId): SignalCandidate | null => {
    const sites = Number(row.sites ?? 0);
    const examples = examplesFrom(row.examples).slice(0, 8);
    if (!Number.isInteger(sites) || sites < MIN_SITES || examples.length < MIN_SITES) return null;
    return {
      clientId,
      signalType: "link_resource_gap",
      entityType: "client",
      entityId: "link_prospects",
      severity: sites >= 10 ? "high" : "medium",
      confidence: 0.7,
      evidence: { sites, examples },
      fingerprint: signalFingerprint(clientId, "link_resource_gap", "link_prospects"),
      groupKey: "client:link_resource",
    };
  },
};

export function describeResourceGap({ evidence }: SignalCandidate): string {
  const examples = evidence.examples as readonly Example[];
  return (
    `${String(evidence.sites)} relevant sites link to competitors on subjects this site has no page ` +
    `about. Their pages: ${examples.map(({ domain, title }) => `"${title}" (${domain})`).join("; ")}. ` +
    "Choose one subject the business knows first hand and draft a page its readers would keep: a " +
    "guide, a specification sheet, a worked method, a calculator or original figures. Before anything " +
    "is written, the owner has to confirm who it is for, the facts and figures it states and where " +
    "they come from, and any certificate, client or environmental claim. Leave out what nobody confirms."
  );
}
