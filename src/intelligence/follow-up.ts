/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Follow-up Jobs (ADR-0016)
 *
 * The one enqueue path for the job a proposal leads to, shared by triage and the
 * approved-action sweep.
 *
 * A job handler reads `clientDomain` and `clientConfig` off its payload and does
 * not look the client up. The scheduler's fan-out attaches both; a follow-up that
 * carried only `clientId` ran anyway and did the wrong thing quietly — vitals
 * tested `https://undefined`, competitor analysis saw zero keywords, and the FAQ
 * job missed the canonical client id. So the payload here has the fan-out's
 * shape, and a client that cannot fill it gets no job.
 *
 * The payload names a client and no action, so one run serves every proposal that
 * asked for it, and each run costs provider money. A client therefore gets a given
 * follow-up job at most once per UTC day, and never a second one while the first
 * is still waiting. A proposal that asks in between is covered by that run.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "../core/database/index.js";
import { deterministicJobId } from "../core/job-id.js";
import { createModuleLogger } from "../core/logger.js";
import { PAID_JOBS, paidCallsOff } from "../core/paid-calls.js";
import type { Scheduler } from "../core/scheduler.js";
import { followUpJobBlockedReason, type IntelligenceCapabilities } from "./mode.js";
import { mergeMetadataSql } from "./release-stamp.js";

const logger = createModuleLogger("intelligence:follow-up");

/** The columns of a `clients` row a job payload is built from. */
export interface FollowUpClient {
  readonly id: string;
  readonly domain: string;
  readonly config: unknown;
}

/** Same keys as the per-client payload in `Scheduler.processJob`'s fan-out. */
export type ClientJobPayload = {
  clientId: string;
  clientDomain: string;
  clientConfig: unknown;
};

/** The payload a client-scoped handler expects, or null when the row cannot supply it. */
export function clientJobPayload(client: FollowUpClient | undefined): ClientJobPayload | null {
  if (!client?.domain?.trim()) return null;
  return { clientId: client.id, clientDomain: client.domain, clientConfig: client.config };
}

/**
 * How long a queued job that never reported back still counts as waiting. A job
 * lost with its Redis must not hold back every later one for good.
 */
const PENDING_LIMIT_MS = 48 * 3_600_000;

/** `action_log.metadata.follow_up`: how a proposal's follow-up was dealt with. */
interface FollowUpRecord {
  /** `covered`: a run already queued for this client serves this proposal too. */
  readonly status: "queued" | "covered";
  readonly job: string;
  /** ISO instant, UTC. */
  readonly at: string;
}

/**
 * Whether a run of this job already queued for the client serves a new request:
 * one from today, or an older one that has not finished yet.
 *
 * Read from our own rows and not from the queue, which forgets a completed job
 * after a hundred others.
 */
async function alreadyCovered(job: string, clientId: string, now: Date): Promise<boolean> {
  const { actionLog, jobExecutions } = schema;
  const db = getDb();
  const [last] = await db
    .select({ at: sql<string | null>`max(${actionLog.metadata} #>> '{follow_up,at}')` })
    .from(actionLog)
    .where(
      and(
        eq(actionLog.clientId, clientId),
        sql`${actionLog.metadata} #>> '{follow_up,status}' = 'queued'`,
        sql`${actionLog.metadata} #>> '{follow_up,job}' = ${job}`,
      ),
    );
  if (!last?.at) return false;
  if (last.at.slice(0, 10) === utcDay(now)) return true;

  const queuedAt = new Date(last.at);
  if (now.getTime() - queuedAt.getTime() > PENDING_LIMIT_MS) return false;
  const finished = await db
    .select({ id: jobExecutions.id })
    .from(jobExecutions)
    .where(
      and(
        eq(jobExecutions.jobName, job),
        eq(jobExecutions.clientId, clientId),
        gte(jobExecutions.startedAt, queuedAt),
        inArray(jobExecutions.status, ["completed", "failed"]),
      ),
    )
    .limit(1);
  return finished.length === 0;
}

function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Get a proposal its follow-up job, and record on the row that it has one.
 *
 * Returns null when nothing could be done and the row stays unrecorded, to be
 * asked for again; the reason is logged.
 *
 * Enqueue, then record. The job id is the client, the job and the day, so a caller
 * that dies in between, or two at once, present the same id and BullMQ keeps one.
 */
export async function requestFollowUp(input: {
  scheduler: Scheduler | undefined;
  job: string;
  actionLogId: string;
  clientId: string;
  client: FollowUpClient | undefined;
  capabilities: IntelligenceCapabilities;
  now?: Date;
}): Promise<FollowUpRecord["status"] | null> {
  const { scheduler, job, actionLogId, clientId, capabilities, now = new Date() } = input;
  if (!scheduler) {
    logger.warn({ job, clientId }, "No scheduler available — follow-up job not queued");
    return null;
  }

  // Guards the queue itself rather than the decision that led here, so no caller
  // can route outreach without the flag.
  const blocked = followUpJobBlockedReason(job, capabilities);
  if (blocked) {
    logger.info(
      { job, clientId, reason: blocked, mode: capabilities.mode },
      "Follow-up job withheld by rollout gate",
    );
    return null;
  }

  // A paid job queued while paid calls are off is skipped and never asked for
  // again, so the request waits until they are back on.
  if (PAID_JOBS.has(job) && paidCallsOff()) {
    logger.info({ job, clientId }, "Follow-up job waits: paid calls are off (DAILY_SPEND_CAP=0)");
    return null;
  }

  const payload = clientJobPayload(input.client);
  if (!payload) {
    logger.warn({ job, clientId }, "Client row or domain missing — follow-up job skipped");
    return null;
  }

  const covered = await alreadyCovered(job, clientId, now);
  if (!covered) {
    await scheduler.addJob(job, payload, {
      jobId: deterministicJobId("intel", clientId, job, utcDay(now)),
    });
  }

  const record: FollowUpRecord = {
    status: covered ? "covered" : "queued",
    job,
    at: now.toISOString(),
  };
  await getDb()
    .update(schema.actionLog)
    .set({ metadata: mergeMetadataSql(schema.actionLog.metadata, { follow_up: record }) })
    // First record wins. A second sweep holding the same row sees the first one's run
    // and would write `covered` over `queued`, and so forget that a run was queued.
    .where(
      and(
        eq(schema.actionLog.id, actionLogId),
        sql`${schema.actionLog.metadata} -> 'follow_up' IS NULL`,
      ),
    );
  return record.status;
}
