/* L9_META
 * layer: reporting
 * role: client_outcome_report_job
 * status: active
 * version: 1.0.0
 */

/**
 * Weekly outcome-report job. Monday 07:00 UTC — after the overnight ranking
 * (06:00) and engagement (05:00) collection — it snapshots the closed ISO week
 * for every active client (scheduler fan-out). Deterministic: zero tokens.
 *
 * The same job runs on the other days at 07:00 only to repair: a section that
 * failed to load (PostHog down, table not migrated) is filled in once it loads.
 * Those runs create no report, write nothing when nothing failed, send nothing
 * and call no paid provider. BullMQ does not retry this job, so without them a
 * failed section would stay empty for good.
 */

import type { Job } from "bullmq";
import { createModuleLogger } from "../core/logger.js";
import type { Scheduler } from "../core/scheduler.js";
import { previousWeekPeriod } from "./outcome-report.js";
import { persistOutcomeSnapshot } from "./outcome-report-data.js";

const logger = createModuleLogger("reporting:outcome-job");

export const OUTCOME_REPORT_JOB = "reports:outcome-weekly";
const MONDAY = 1;

export async function runOutcomeReportJob(
  job: Pick<Job, "data"> & { timestamp?: number },
  now: () => Date = () => new Date(),
  persist: typeof persistOutcomeSnapshot = persistOutcomeSnapshot,
): Promise<void> {
  const clientId = job.data?.clientId;
  if (typeof clientId !== "string" || !clientId) return;
  const at = now();
  const period = previousWeekPeriod(at);
  // The day the job was queued, so a Monday job that runs late still creates.
  const queuedAt = job.timestamp === undefined ? at : new Date(job.timestamp);
  const repairOnly = queuedAt.getUTCDay() !== MONDAY;
  const { created, repaired } = await persist(clientId, period, at, { repairOnly });
  logger.info(
    { clientId, periodFrom: period.from.toISOString(), created, repaired },
    created ? "Weekly outcome report stored" : "Weekly outcome report checked",
  );
}

export function registerOutcomeReportHandlers(scheduler: Scheduler): void {
  scheduler.registerDefinition({
    name: OUTCOME_REPORT_JOB,
    module: "serp-intelligence",
    cron: "0 7 * * *",
    handler: "runOutcomeReportJob",
    clientScoped: true,
    tokenBudget: { maxFastTokensPerRun: 0, maxStrategicTokensPerRun: 0, cooldownMinutes: 0 },
    enabled: true,
  });
  scheduler.registerHandler(OUTCOME_REPORT_JOB, (job) => runOutcomeReportJob(job));
}
