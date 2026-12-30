/* L9_META
 * layer: core
 * role: seo_bot_engine
 * status: active
 */

import type { Job } from "bullmq";
import type { Logger } from "pino";

/**
 * A job that ran, was recorded as completed and had nothing to work on says so, in these
 * words and with its reason, so that one search of the log finds every such run.
 */
export const NOTHING_TO_DO = "Nothing to do for this client";

export const NO_SEARCH_TERMS = "the client has no search terms";

export function nothingToDo(
  logger: Pick<Logger, "info">,
  job: Pick<Job, "name" | "data">,
  reason: string,
): void {
  const { clientId, clientDomain } = job.data;
  logger.info({ jobName: job.name, clientId, clientDomain, reason }, NOTHING_TO_DO);
}
