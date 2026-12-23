/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * When each keyword of a scheduled job was last attempted, so that a run over the
 * keyword cap starts with the ones that waited longest.
 *
 * An attempt counts whatever its outcome. The result tables cannot answer this: a
 * keyword whose check fails, or that has no competitor, writes no row there and
 * would look unchecked, and be first in line, on every run.
 *
 * Kept as one `job_executions` row per client and job (job name
 * `<job>:keyword-attempts`), the table the outcome snapshots and the transport
 * check already keep their state in. No migration: its `metadata` jsonb column
 * exists. The row is replaced on each run, not appended to.
 */

import { and, desc, eq } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";

const KIND = "keyword_attempts";

export interface KeywordAttempts {
  /** The stored row, or null when the job has recorded none for this client. */
  readonly rowId: string | null;
  readonly lastAttempt: ReadonlyMap<string, Date>;
}

const attemptsJob = (jobName: string) => `${jobName}:keyword-attempts`;

/** The attempts one stored row holds; entries that do not parse are left out. */
function attemptsFromMetadata(metadata: unknown): Map<string, Date> {
  const attempts = new Map<string, Date>();
  const stored = metadata as { kind?: unknown; lastAttempt?: unknown } | null | undefined;
  if (stored?.kind !== KIND || typeof stored.lastAttempt !== "object") return attempts;
  for (const [keyword, at] of Object.entries(stored.lastAttempt ?? {})) {
    const date = new Date(typeof at === "string" ? at : Number.NaN);
    if (!Number.isNaN(date.getTime())) attempts.set(keyword, date);
  }
  return attempts;
}

export async function loadKeywordAttempts(
  clientId: string,
  jobName: string,
): Promise<KeywordAttempts> {
  const [row] = await getDb()
    .select({ id: schema.jobExecutions.id, metadata: schema.jobExecutions.metadata })
    .from(schema.jobExecutions)
    .where(
      and(
        eq(schema.jobExecutions.jobName, attemptsJob(jobName)),
        eq(schema.jobExecutions.clientId, clientId),
      ),
    )
    .orderBy(desc(schema.jobExecutions.startedAt))
    .limit(1);
  return { rowId: row?.id ?? null, lastAttempt: attemptsFromMetadata(row?.metadata) };
}

/** Stamp `attempted` now, and forget keywords the client no longer has. */
export async function recordKeywordAttempts(input: {
  clientId: string;
  jobName: string;
  previous: KeywordAttempts;
  attempted: readonly string[];
  /** Every keyword the job could have chosen from. */
  known: readonly string[];
}): Promise<void> {
  const now = new Date();
  const attempts = new Map(input.previous.lastAttempt);
  for (const keyword of input.attempted) attempts.set(keyword, now);
  const known = new Set(input.known);
  const values = {
    status: "completed",
    startedAt: now,
    completedAt: now,
    durationMs: 0,
    metadata: {
      kind: KIND,
      lastAttempt: Object.fromEntries(
        [...attempts].filter(([k]) => known.has(k)).map(([k, at]) => [k, at.toISOString()]),
      ),
    },
  };
  const db = getDb();
  if (input.previous.rowId) {
    await db
      .update(schema.jobExecutions)
      .set(values)
      .where(eq(schema.jobExecutions.id, input.previous.rowId));
    return;
  }
  await db
    .insert(schema.jobExecutions)
    .values({ jobName: attemptsJob(input.jobName), clientId: input.clientId, ...values });
}
