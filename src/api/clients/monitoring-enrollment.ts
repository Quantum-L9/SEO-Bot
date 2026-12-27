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
 *  - `vitals:verify-discoverability` is queued when the handoff records a new
 *    production release, keyed on the contract digest, or provided a new or
 *    changed site spec, keyed on the site-spec digest, so the verifier does not
 *    wait for its 12-hour cron. It has no provider cost.
 *
 * Enqueue is fail-open per job: the client is already active, so the cron
 * schedule still covers it. What a registration still owes is not lost, though:
 * the planned jobs are written to `clients.config.monitoring_enrollment.pending`
 * in the same upsert that activates the client, and each one is removed once it
 * is queued. A replay finds what is left there and queues it, so a queue outage
 * or a crash between the two costs a retry and not the baseline. Queuing one
 * twice is harmless: the job id is the same.
 */

import { and, eq, type SQL, sql } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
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

/** One job to queue and the key its deduplicating job id is built from. */
export interface PlannedJob {
  job: EnrollmentJob;
  key: string;
}

export interface EnrollmentPlanInput {
  contractDigest: string;
  /** True when this registration is what made the client active. */
  firstActivation: boolean;
  /**
   * What to verify now, as the job-id key: the handoff digest of a new production
   * release, or the digest of a new or changed site spec; absent when neither.
   */
  verifyKey?: string;
  /** Jobs an earlier registration planned and never queued, still worth running. */
  carriedOver?: readonly PlannedJob[];
}

export interface MonitoringEnrollmentInput {
  clientId: string;
  clientDomain: string;
  clientConfig: Record<string, unknown>;
  plan: readonly PlannedJob[];
}

export interface MonitoringEnrollmentResult {
  queued: Array<PlannedJob & { jobId: string }>;
  failed: Array<PlannedJob & { jobId: string; error: string }>;
}

export function baselineJobId(jobName: string, clientId: string, key: string): string {
  // A digest may be prefixed ("sha256:…"); keep only its hex body, bounded.
  const bounded = key.replace(/^[a-z0-9]+:/i, "").slice(0, 32);
  return deterministicJobId("baseline", jobName, clientId, bounded);
}

/** The jobs one registration queues, in order, each with its dedup key. */
export function enrollmentPlan(input: EnrollmentPlanInput): PlannedJob[] {
  const plan: PlannedJob[] = [];
  for (const job of BASELINE_MONITORING_JOBS) {
    if (PAID_BASELINE_MONITORING_JOBS.includes(job)) {
      if (input.firstActivation) plan.push({ job, key: FIRST_ACTIVATION_KEY });
    } else {
      plan.push({ job, key: input.contractDigest });
    }
  }
  if (input.verifyKey) {
    plan.push({ job: VERIFY_DISCOVERABILITY_ENROLLMENT_JOB, key: input.verifyKey });
  }
  for (const item of input.carriedOver ?? []) {
    if (!plan.some(({ job, key }) => job === item.job && key === item.key)) plan.push(item);
  }
  return plan;
}

/** The `clients.config` key that records which planned jobs are not queued yet. */
export const MONITORING_ENROLLMENT_KEY = "monitoring_enrollment";

const ENROLLMENT_JOBS: ReadonlySet<string> = new Set<EnrollmentJob>([
  ...BASELINE_MONITORING_JOBS,
  VERIFY_DISCOVERABILITY_ENROLLMENT_JOB,
]);

function isPlannedJob(value: unknown): value is PlannedJob {
  if (typeof value !== "object" || value === null) return false;
  const { job, key } = value as Record<string, unknown>;
  return typeof job === "string" && ENROLLMENT_JOBS.has(job) && typeof key === "string";
}

/**
 * The jobs a client row records as planned but not queued. A row without the
 * record (registered before it existed) owes nothing: what happened to its
 * baselines is unknown, and guessing would spend on a billed provider.
 */
export function pendingEnrollment(config: Record<string, unknown> | undefined): PlannedJob[] {
  const record = config?.[MONITORING_ENROLLMENT_KEY];
  if (typeof record !== "object" || record === null) return [];
  const { pending } = record as Record<string, unknown>;
  return Array.isArray(pending)
    ? pending.filter(isPlannedJob).map(({ job, key }) => ({ job, key }))
    : [];
}

/** The config entry a registration stores before it queues `plan`. */
export function enrollmentRecord(plan: readonly PlannedJob[]): {
  [MONITORING_ENROLLMENT_KEY]: { pending: readonly PlannedJob[] };
} {
  return { [MONITORING_ENROLLMENT_KEY]: { pending: plan } };
}

/**
 * Removes the queued jobs from the row's pending list. The list is edited in
 * the database, not rewritten from memory, so jobs a concurrent registration
 * recorded in the meantime stay.
 */
export async function settleEnrollment(
  clientId: string,
  queued: readonly PlannedJob[],
): Promise<void> {
  if (queued.length === 0) return;
  const { config, id } = schema.clients;
  const done = JSON.stringify(queued.map(({ job, key }) => ({ job, key })));
  const path = sql.raw(`'{${MONITORING_ENROLLMENT_KEY},pending}'`);
  const remaining: SQL = sql`coalesce((select jsonb_agg(item) from jsonb_array_elements(${config} #> ${path}) as pending(item) where not (${done}::jsonb @> jsonb_build_array(item))), '[]'::jsonb)`;
  await getDb()
    .update(schema.clients)
    .set({ config: sql`jsonb_set(${config}, ${path}, ${remaining})` })
    .where(and(eq(id, clientId), sql`jsonb_typeof(${config} #> ${path}) = 'array'`));
}

export async function enrollClientMonitoring(
  input: MonitoringEnrollmentInput,
  enqueue: EnqueueMonitoringJob,
): Promise<MonitoringEnrollmentResult> {
  const result: MonitoringEnrollmentResult = { queued: [], failed: [] };
  for (const { job, key } of input.plan) {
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
      result.queued.push({ job, key, jobId });
    } catch (error) {
      result.failed.push({
        job,
        key,
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
