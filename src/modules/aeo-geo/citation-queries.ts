/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Which questions a citation check asks. The set is read, never generated, so two
 * runs ask the same questions until the client's own configuration or content plan
 * changes, and a citation rate can be compared with the last one.
 *
 * In order of authority:
 *   1. `declared`: the operator's `aeoQueries`;
 *   2. `content_plan`: what the client's sealed PageContentContract says its pages
 *      answer. These are the blueprint's own questions and target queries, so they
 *      are inferred: nobody was observed asking them;
 *   3. `target_keywords`: the client's keywords as they stand, also inferred.
 */

import { createHash } from "node:crypto";
import type { PageContentContractV1 } from "@quantum-l9/bot-interop";

/** Most queries one run asks: each is one paid request. */
export const CITATION_QUERY_LIMIT = 10;

export type CitationQueryBasis = "declared" | "content_plan" | "target_keywords";

export interface CitationQuery {
  query: string;
  /** The route whose content plan asks it; null for the other two bases. */
  routeId: string | null;
}

export interface CitationQuerySet {
  basis: CitationQueryBasis;
  /** Declared by the operator, or inferred by the bot. Never "observed". */
  provenance: "declared" | "inferred";
  /** Identity of the exact questions asked: equal digests are comparable runs. */
  digest: string;
  queries: CitationQuery[];
}

const queryKey = (query: string): string => query.trim().replace(/\s+/g, " ").toLowerCase();

const texts = (values: unknown, routeId: string | null = null): CitationQuery[] =>
  (Array.isArray(values) ? values : [])
    .filter((value): value is string => typeof value === "string")
    .map((query) => ({ query, routeId }));

function unique(queries: readonly CitationQuery[]): CitationQuery[] {
  const seen = new Set<string>();
  return queries.filter(({ query }) => {
    const key = queryKey(query);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The plan's queries, one per route before a second from any: a run is capped, and
 * a long first page must not use up the whole of it. A route is asked its questions
 * first, since that is how people ask an answer engine, then its primary query.
 */
function planQueries(plan: PageContentContractV1): CitationQuery[] {
  const perRoute = plan.routes.map((route) =>
    unique(
      texts(
        [
          ...route.sections.flatMap((section) => section.content_requirements.questions),
          route.search_context.primary_query,
        ],
        route.route_id,
      ),
    ),
  );
  const depth = Math.max(0, ...perRoute.map((queries) => queries.length));
  return Array.from({ length: depth }, (_, at) =>
    perRoute.flatMap((queries) => queries[at] ?? []),
  ).flat();
}

/** The queries a client's citation check asks, or null when it has none to ask. */
export function citationQuerySet(
  clientConfig: unknown,
  plan: PageContentContractV1 | undefined,
): CitationQuerySet | null {
  const config = (clientConfig ?? {}) as { aeoQueries?: unknown; targetKeywords?: unknown };
  const keywords = Array.isArray(config.targetKeywords)
    ? config.targetKeywords.map((entry) => (entry as { keyword?: unknown } | null)?.keyword)
    : [];
  const candidates: Array<[CitationQueryBasis, CitationQuery[]]> = [
    ["declared", texts(config.aeoQueries)],
    ["content_plan", plan ? planQueries(plan) : []],
    ["target_keywords", texts(keywords)],
  ];
  for (const [basis, found] of candidates) {
    const queries = unique(found).slice(0, CITATION_QUERY_LIMIT);
    if (queries.length === 0) continue;
    return {
      basis,
      provenance: basis === "declared" ? "declared" : "inferred",
      digest: createHash("sha256")
        .update(JSON.stringify(queries.map(({ query }) => queryKey(query)).sort()))
        .digest("hex"),
      queries: queries.map((entry) => ({ ...entry, query: entry.query.trim() })),
    };
  }
  return null;
}
