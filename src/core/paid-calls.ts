/* L9_META
 * layer: core
 * role: seo_bot_engine
 * status: active
 */

/**
 * The operator's off switch for paid provider calls: DAILY_SPEND_CAP=0.
 *
 * Two layers. A scheduled job that can reach a paid provider is skipped whole, so
 * the switch does not fail jobs and raise alerts every day. Behind that, every
 * paid transport refuses on its own: the spend ledger (DataForSEO and DeepSeek),
 * the LLM router gate, the Perplexity observation and the Hunter lookup. A build
 * requested through the API reaches only the second layer, and is refused.
 */

import type { Job } from "bullmq";
import { getConfig } from "./config.js";
import { createModuleLogger } from "./logger.js";
import type { Scheduler } from "./scheduler.js";

const logger = createModuleLogger("paid-calls");

/** Every scheduled job that can call DataForSEO, DeepSeek, the LLM router, Perplexity or Hunter. */
export const PAID_JOBS: ReadonlySet<string> = new Set([
  "serp:check-rankings",
  "serp:competitor-analysis",
  "serp:generate-surpass-plan",
  "serp:discoverability-rank-monitor",
  "reports:weekly-summary",
  "aeo:check-citations",
  "aeo:optimize-faqs",
  "aeo:discoverability-citation-monitor",
  "links:discover-prospects",
  "links:process-outreach",
  "links:snapshot-referring-domains",
  "behavior:generate-insights",
  "intel:synthesize-plans",
]);

export function paidCallsOff(): boolean {
  return getConfig().DAILY_SPEND_CAP === 0;
}

/**
 * The scheduler to register job handlers on: a paid job's handler is replaced by
 * one that skips, with one log line, while paid calls are off. Everything else is
 * the scheduler itself.
 */
export function withPaidCallsSwitch(scheduler: Scheduler): Scheduler {
  const gated = Object.create(scheduler) as Scheduler;
  gated.registerHandler = (jobName, handler) => {
    if (!PAID_JOBS.has(jobName)) {
      scheduler.registerHandler(jobName, handler);
      return;
    }
    scheduler.registerHandler(jobName, async (job: Job) => {
      if (paidCallsOff()) {
        logger.info(
          { jobName, clientId: job.data?.clientId },
          "Job skipped: paid provider calls are off (DAILY_SPEND_CAP=0)",
        );
        return;
      }
      await handler(job);
    });
  };
  return gated;
}
