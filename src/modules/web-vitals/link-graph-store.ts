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

import { and, desc, eq } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import {
  compareLinkGraphs,
  type LinkGraphChange,
  type LiveLinkGraph,
} from "./internal-link-graph.js";

export const LINK_GRAPH_JOB = "vitals:verify-discoverability:links";

export interface LinkGraphStore {
  last(clientId: string): Promise<LiveLinkGraph | null>;
  record(
    clientId: string,
    graph: LiveLinkGraph,
    change: LinkGraphChange | null,
    checkedAt: string,
  ): Promise<void>;
}

/** The graph of one stored row, or null when the row is not a link graph. */
export function linkGraphFromMetadata(metadata: unknown): LiveLinkGraph | null {
  const row = metadata as { kind?: unknown; graph?: LiveLinkGraph } | null;
  const graph = row?.kind === "internal_link_graph" ? row.graph : undefined;
  const lists = [graph?.pages, graph?.orphans, graph?.unreachable, graph?.too_deep, graph?.repairs];
  return graph && typeof graph.complete === "boolean" && lists.every(Array.isArray) ? graph : null;
}

export class JobExecutionLinkGraphStore implements LinkGraphStore {
  async last(clientId: string): Promise<LiveLinkGraph | null> {
    const [row] = await getDb()
      .select({ metadata: schema.jobExecutions.metadata })
      .from(schema.jobExecutions)
      .where(
        and(
          eq(schema.jobExecutions.jobName, LINK_GRAPH_JOB),
          eq(schema.jobExecutions.clientId, clientId),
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

/** Compare this run with the last one and keep it. */
export async function recordLinkGraph(
  store: LinkGraphStore,
  clientId: string,
  graph: LiveLinkGraph,
  checkedAt: string,
): Promise<LinkGraphChange | null> {
  const change = compareLinkGraphs(await store.last(clientId), graph);
  await store.record(clientId, graph, change, checkedAt);
  return change;
}
