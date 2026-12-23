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
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { deterministicJobId } from "../core/job-id.js";
import { createModuleLogger } from "../core/logger.js";
import type { Scheduler } from "../core/scheduler.js";
import { followUpJobBlockedReason, type IntelligenceCapabilities } from "./mode.js";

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
 * Queue one follow-up job. Returns whether it was queued; every refusal is logged.
 *
 * `dedupeKey` must be stable across a retry of the caller. It goes through
 * `deterministicJobId` because a BullMQ custom id may not contain `:`, and job
 * names do.
 */
export async function queueFollowUpJob(input: {
  scheduler: Scheduler | undefined;
  job: string;
  clientId: string;
  client: FollowUpClient | undefined;
  capabilities: IntelligenceCapabilities;
  dedupeKey: string;
}): Promise<boolean> {
  const { scheduler, job, clientId, capabilities } = input;
  if (!scheduler) {
    logger.warn({ job, clientId }, "No scheduler available — follow-up job not queued");
    return false;
  }

  // Guards the queue itself rather than the decision that led here, so no caller
  // can route outreach without the flag.
  const blocked = followUpJobBlockedReason(job, capabilities);
  if (blocked) {
    logger.info(
      { job, clientId, reason: blocked, mode: capabilities.mode },
      "Follow-up job withheld by rollout gate",
    );
    return false;
  }

  const payload = clientJobPayload(input.client);
  if (!payload) {
    logger.warn({ job, clientId }, "Client row or domain missing — follow-up job skipped");
    return false;
  }

  await scheduler.addJob(job, payload, {
    jobId: deterministicJobId("intel", clientId, input.dedupeKey, job),
  });
  return true;
}
