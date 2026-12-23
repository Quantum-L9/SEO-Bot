/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Spend control for DataForSEO calls made by scheduled jobs.
 *
 * A scheduled job spends on the same ledger, and under the same ceilings, as a
 * build: DEFAULT_CLIENT_MONTHLY_BUDGET, DEFAULT_CLIENT_WEEKLY_CEILING,
 * GLOBAL_MONTHLY_HARD_CEILING and, when set, DAILY_SPEND_CAP. Those are summed
 * per client over the calendar period, so no choice of run id lets a repeated
 * run start from zero. The run id groups the spend: it is stable for one job in
 * one ISO week (the period of the weekly ceiling), so every fire, manual
 * trigger and re-run of that week reads as one total in the ledger.
 *
 * No per-run ceiling is recorded. `/backlinks/summary/live` has no price known
 * before the call, and the ledger refuses an unpriced call under a build
 * ceiling, which would stop competitor analysis at its first keyword.
 */

import { UnrecoverableError } from "bullmq";
import { BudgetExhaustedError, SpendLedgerIoError } from "../build-intelligence/deepseek-llm.js";
import { dataForSeoSpendGate } from "../build-intelligence/provider-spend.js";
import { isoWeekKey } from "../build-intelligence/spend-ledger.js";
import { createModuleLogger } from "../core/logger.js";
import { LlmSpendRefusedError } from "../llm/errors.js";
import { DataForSeoClient } from "./dataforseo.js";

const logger = createModuleLogger("scheduled-dataforseo");

/** The ledger build id of one scheduled job in one ISO week (UTC). */
export function scheduledRunId(jobName: string, now: Date = new Date()): string {
  return `scheduled:${jobName}:${isoWeekKey(now)}`;
}

/** A DataForSEO client whose every call is reserved before it is sent. */
export function scheduledDataForSeo(clientId: string, jobName: string): DataForSeoClient {
  return new DataForSeoClient(
    undefined,
    dataForSeoSpendGate({ clientId, buildId: scheduledRunId(jobName) }),
  );
}

/**
 * End the job when `error` is a spend refusal; return for any other error.
 *
 * Every later call would be refused on the same ceiling, so the job stops here.
 * It fails with the refusal as its recorded reason, and UnrecoverableError
 * keeps BullMQ from retrying it. An LLM refusal counts too: it is the same
 * ledger, and going on would buy evidence that nothing can score.
 */
export function failOnSpendRefusal(error: unknown, progress: string): void {
  if (
    error instanceof BudgetExhaustedError ||
    error instanceof SpendLedgerIoError ||
    error instanceof LlmSpendRefusedError
  ) {
    throw new UnrecoverableError(`${error.code}: ${error.message}. Job stopped: ${progress}`);
  }
}

const RANKED_FIRST = ["critical", "high", "medium", "low"];

/**
 * At most `max` keywords, in their existing order. Over the cap, the highest
 * priorities are kept and the dropped keywords are named in a warning.
 */
export function capScheduledKeywords<T extends { keyword: string; priority?: string }>(
  keywords: T[],
  max: number,
  context: { clientId: string; jobName: string; setting: string },
): T[] {
  if (keywords.length <= max) return keywords;
  const rank = (k: T) => {
    const index = RANKED_FIRST.indexOf(k.priority ?? "");
    return index === -1 ? RANKED_FIRST.length : index;
  };
  const kept = new Set([...keywords].sort((a, b) => rank(a) - rank(b)).slice(0, max));
  logger.warn(
    {
      ...context,
      max,
      total: keywords.length,
      dropped: keywords.filter((k) => !kept.has(k)).map((k) => k.keyword),
    },
    "Keyword cap reached: the dropped keywords are not checked in this run",
  );
  return keywords.filter((k) => kept.has(k));
}
