/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The live link graph of each verification run, kept as append-only
 * `job_executions` rows (job name LINK_GRAPH_JOB) beside the transport
 * snapshots. No migration: the table and its `metadata` column already exist.
 * This module only INSERTs and SELECTs.
 */

import { and, desc, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import {
  compareLinkGraphs,
  type LinkGraphChange,
  type LiveLinkGraph,
} from "./internal-link-graph.js";

export const LINK_GRAPH_JOB = "vitals:verify-discoverability:links";

export interface StoredLinkGraph {
  checkedAt: string;
  graph: LiveLinkGraph;
}

export interface LinkGraphStore {
  /** The newest check, or the newest one that read every page. */
  last(clientId: string, only?: "complete"): Promise<StoredLinkGraph | null>;
  record(
    clientId: string,
    graph: LiveLinkGraph,
    change: LinkGraphChange | null,
    checkedAt: string,
  ): Promise<void>;
}

/** The graph of one stored row, or null when the row is not a link graph. */
export function linkGraphFromMetadata(metadata: unknown): StoredLinkGraph | null {
  const row = metadata as { kind?: unknown; checkedAt?: unknown; graph?: LiveLinkGraph } | null;
  const graph = row?.kind === "internal_link_graph" ? row.graph : undefined;
  if (typeof row?.checkedAt !== "string" || typeof graph?.complete !== "boolean") return null;
  const lists = [
    graph.pages,
    graph.orphans,
    graph.unreachable,
    graph.too_deep,
    graph.unchecked_links,
    graph.repairs,
  ];
  return lists.every(Array.isArray) ? { checkedAt: row.checkedAt, graph } : null;
}

export class JobExecutionLinkGraphStore implements LinkGraphStore {
  async last(clientId: string, only?: "complete"): Promise<StoredLinkGraph | null> {
    const [row] = await getDb()
      .select({ metadata: schema.jobExecutions.metadata })
      .from(schema.jobExecutions)
      .where(
        and(
          eq(schema.jobExecutions.jobName, LINK_GRAPH_JOB),
          eq(schema.jobExecutions.clientId, clientId),
          only && sql`${schema.jobExecutions.metadata} #>> '{graph,complete}' = 'true'`,
        ),
      )
      .orderBy(desc(schema.jobExecutions.startedAt))
      .limit(1);
    return row ? linkGraphFromMetadata(row.metadata) : null;
  }

  async record(
    clientId: string,
    graph: LiveLinkGraph,
    change: LinkGraphChange | null,
    checkedAt: string,
  ): Promise<void> {
    const at = new Date(checkedAt);
    await getDb()
      .insert(schema.jobExecutions)
      .values({
        jobName: LINK_GRAPH_JOB,
        clientId,
        status: "completed",
        startedAt: at,
        completedAt: at,
        durationMs: 0,
        metadata: { kind: "internal_link_graph", checkedAt, graph, change },
      });
  }
}

/** Compare this run with the last one that read every page, and keep it. */
export async function recordLinkGraph(
  store: LinkGraphStore,
  clientId: string,
  graph: LiveLinkGraph,
  checkedAt: string,
): Promise<LinkGraphChange | null> {
  const before = await store.last(clientId, "complete");
  const change = compareLinkGraphs(before?.graph ?? null, graph);
  await store.record(clientId, graph, change, checkedAt);
  return change;
}
