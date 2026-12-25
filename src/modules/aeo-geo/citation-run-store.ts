/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The evidence of one citation check, kept as an append-only `job_executions` row
 * (job name CITATION_RUN_JOB), as the transport check keeps its certificates. No
 * migration: the table and its `metadata` jsonb column already exist.
 *
 * `aeo_citations` keeps the results the reports and signals read. This row keeps
 * what those cannot say: which questions were asked and why, which model answered,
 * what each cited source was taken for, what could not be observed, and the cost.
 */

import { type SQL, sql } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import type { CitationObservation } from "./citation-attribution.js";
import type { CitationQuerySet } from "./citation-queries.js";

export const CITATION_RUN_JOB = "aeo:check-citations:evidence";

/**
 * SQL: when this client's first recorded run started, or NULL when it has none.
 *
 * `aeo_citations` rows older than that were matched by substring, over questions
 * that changed weekly (ADR-0014, amendment of 2026-12-24). They are kept, but they
 * are not comparable with later ones, so no trend, verdict or proposal may mix the two.
 */
export function firstCitationRunSql(clientId: string): SQL {
  return sql`(SELECT min(started_at) FROM job_executions
    WHERE client_id = ${clientId}::uuid AND job_name = ${CITATION_RUN_JOB})`;
}

export interface CitationRunEvidence {
  kind: "citation_run";
  engine: string;
  /** What was observed: the provider's API, not what a person sees in its app. */
  surface: "api";
  site: string;
  /** Digest of the sealed content plan in force, when the client has one. */
  contentPlan: string | null;
  querySet: Pick<CitationQuerySet, "basis" | "provenance" | "digest">;
  checkedAt: string;
  /** The provider-reported cost of the replies that reported one. */
  reportedCostUsd: number;
  results: Array<Record<string, unknown>>;
}

/** Build the evidence of one run; pure. `observations[i]` answers `querySet.queries[i]`. */
export function citationRunEvidence(input: {
  engine: string;
  site: string;
  contentPlan: string | null;
  querySet: CitationQuerySet;
  observations: readonly CitationObservation[];
  checkedAt: Date;
}): CitationRunEvidence {
  const { querySet, observations } = input;
  return {
    kind: "citation_run",
    engine: input.engine,
    surface: "api",
    site: input.site,
    contentPlan: input.contentPlan,
    querySet: { basis: querySet.basis, provenance: querySet.provenance, digest: querySet.digest },
    checkedAt: input.checkedAt.toISOString(),
    reportedCostUsd: observations.reduce(
      (sum, o) => sum + (o.status === "observed" ? (o.costUsd ?? 0) : 0),
      0,
    ),
    results: observations.map((o, index) => {
      const routeId = querySet.queries[index]?.routeId ?? null;
      if (o.status === "unobserved") {
        return { query: o.query, routeId, status: o.status, reason: o.reason.slice(0, 300) };
      }
      return {
        query: o.query,
        routeId,
        status: o.status,
        cited: o.cited,
        clientRetrieved: o.clientRetrieved,
        competitorCited: o.competitorCited,
        sources: o.sources,
        model: o.model,
        costUsd: o.costUsd,
      };
    }),
  };
}

export async function recordCitationRun(
  clientId: string,
  evidence: CitationRunEvidence,
  startedAt: Date,
): Promise<void> {
  const completedAt = new Date(evidence.checkedAt);
  // A run that observed nothing measured nothing. Stored as failed, it shows in the
  // failed-jobs view instead of passing for a week in which nobody cited the client.
  const blind = !evidence.results.some((result) => result.status === "observed");
  await getDb()
    .insert(schema.jobExecutions)
    .values({
      jobName: CITATION_RUN_JOB,
      clientId,
      status: blind ? "failed" : "completed",
      ...(blind ? { error: `nothing observed: ${evidence.results[0]?.reason ?? "no query"}` } : {}),
      startedAt,
      completedAt,
      durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
      metadata: evidence,
    });
}
