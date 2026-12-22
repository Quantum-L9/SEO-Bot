/* L9_META
 * layer: api
 * role: website_handoff_monitoring_enrollment
 * status: active
 * version: 1.0.0
 */

/**
 * Monitoring enrollment for a Website-Bot handoff.
 *
 * An active client is picked up by every client-scoped cron fan-out, so the
 * recurring schedule needs no per-client registration. What it does not give
 * is a *baseline*: a site handed off on a Thursday would otherwise wait until
 * the next Wednesday for its first AI-citation check. A registration that
 * durably activates a client therefore queues immediate runs, in three groups:
 *
 *  - Paid baselines (`serp:check-rankings`, `aeo:check-citations`) call billed
 *    providers. They are queued once, when the client is first activated, and
 *    never again for a redeploy: a new release of an already-active site
 *    queues nothing paid. The job id is (job, client), so a concurrent or
 *    repeated first registration cannot queue a second run either.
 *  - Free baselines (`vitals:check-all-sources`, `behavior:pull-engagement`)
 *    are queued per release; the job id is (job, client, contract digest), so
 *    a retry of the same handoff re-queues nothing.
 *  - `vitals:verify-discoverability` is queued when the handoff provided a new
 *    or changed site spec, keyed on the site-spec digest, so the verifier does
 *    not wait for its 12-hour cron.
 *
 * Enqueue is fail-open per job: the client is already active, so the cron
 * schedule still covers it.
 */

import { deterministicJobId } from "../../core/job-id.js";

/** Every baseline of a first activation; none mutates the site or sends outreach. */
export const BASELINE_MONITORING_JOBS = [
  "serp:check-rankings",
  "vitals:check-all-sources",
  "aeo:check-citations",
  "behavior:pull-engagement",
] as const;

export type BaselineMonitoringJob = (typeof BASELINE_MONITORING_JOBS)[number];

/** Baselines that spend on a billed provider: queued at first activation only. */
export const PAID_BASELINE_MONITORING_JOBS: readonly BaselineMonitoringJob[] = [
  "serp:check-rankings",
  "aeo:check-citations",
];

/** Baselines with no provider cost: queued once per release. */
export const RELEASE_BASELINE_MONITORING_JOBS: readonly BaselineMonitoringJob[] =
  BASELINE_MONITORING_JOBS.filter((job) => !PAID_BASELINE_MONITORING_JOBS.includes(job));

/** The discoverability verifier's job name (src/modules/web-vitals/discoverability-job.ts). */
export const VERIFY_DISCOVERABILITY_ENROLLMENT_JOB = "vitals:verify-discoverability";

export type EnrollmentJob = BaselineMonitoringJob | typeof VERIFY_DISCOVERABILITY_ENROLLMENT_JOB;

/** The job-id key of a paid baseline: one per client, whatever the release. */
export const FIRST_ACTIVATION_KEY = "first-activation";

export type EnqueueMonitoringJob = (
  jobName: string,
  data: Record<string, unknown>,
  opts: { jobId: string },
) => Promise<void>;

export interface MonitoringEnrollmentInput {
  clientId: string;
  clientDomain: string;
  clientConfig: Record<string, unknown>;
  contractDigest: string;
  /** True when this registration is what made the client active. */
  firstActivation: boolean;
  /** Digest of a site spec this handoff newly provided or changed; absent otherwise. */
  verifySiteSpecDigest?: string;
}

export interface MonitoringEnrollmentResult {
  queued: Array<{ job: EnrollmentJob; jobId: string }>;
  failed: Array<{ job: EnrollmentJob; jobId: string; error: string }>;
}

export function baselineJobId(jobName: string, clientId: string, key: string): string {
  // A digest may be prefixed ("sha256:…"); keep only its hex body, bounded.
  const bounded = key.replace(/^[a-z0-9]+:/i, "").slice(0, 32);
  return deterministicJobId("baseline", jobName, clientId, bounded);
}

/** The jobs one registration queues, in order, each with its dedup key. */
export function enrollmentPlan(
  input: Pick<
    MonitoringEnrollmentInput,
    "contractDigest" | "firstActivation" | "verifySiteSpecDigest"
  >,
): Array<{ job: EnrollmentJob; key: string }> {
  const plan: Array<{ job: EnrollmentJob; key: string }> = [];
  for (const job of BASELINE_MONITORING_JOBS) {
    if (PAID_BASELINE_MONITORING_JOBS.includes(job)) {
      if (input.firstActivation) plan.push({ job, key: FIRST_ACTIVATION_KEY });
    } else {
      plan.push({ job, key: input.contractDigest });
    }
  }
  if (input.verifySiteSpecDigest) {
    plan.push({ job: VERIFY_DISCOVERABILITY_ENROLLMENT_JOB, key: input.verifySiteSpecDigest });
  }
  return plan;
}

export async function enrollClientMonitoring(
  input: MonitoringEnrollmentInput,
  enqueue: EnqueueMonitoringJob,
): Promise<MonitoringEnrollmentResult> {
  const result: MonitoringEnrollmentResult = { queued: [], failed: [] };
  for (const { job, key } of enrollmentPlan(input)) {
    const jobId = baselineJobId(job, input.clientId, key);
    try {
      await enqueue(
        job,
        {
          clientId: input.clientId,
          clientDomain: input.clientDomain,
          clientConfig: input.clientConfig,
        },
        { jobId },
      );
      result.queued.push({ job, jobId });
    } catch (error) {
      result.failed.push({
        job,
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
