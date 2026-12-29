/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Spend control for DataForSEO and Perplexity calls made by scheduled jobs.
 *
 * A scheduled job spends on the same ledger, and under the same ceilings, as a
 * build: DEFAULT_CLIENT_MONTHLY_BUDGET, DEFAULT_CLIENT_WEEKLY_CEILING,
 * GLOBAL_MONTHLY_HARD_CEILING and, when set, DAILY_SPEND_CAP. Those are summed
 * per client over the calendar period, so no choice of run id lets a repeated
 * run start from zero. The run id groups the spend: it is stable for one job in
 * one ISO week (the period of the weekly ceiling), so every fire, manual
 * trigger and re-run of that week reads as one total in the ledger.
 *
 * Client identity: builds record spend under the canonical client id, so a
 * scheduled job uses `clientConfig.canonicalClientId` and shares the client's
 * ceilings with its builds. A client registered without one, or a job queued
 * without its client config, falls back to the database id. LLM calls made by
 * the SEO modules are recorded under the database id. Every reservation counts
 * all of a site's ids (site-spend-ids.ts), so the ceilings hold for their sum.
 *
 * No per-run ceiling is recorded. The client ceilings already bound a repeated
 * run, and a second figure would need a setting of its own: set too low, it
 * would stop an ordinary run while the client still has budget.
 */

import { UnrecoverableError } from "bullmq";
import { BudgetExhaustedError, SpendLedgerIoError } from "../build-intelligence/deepseek-llm.js";
import { providerSpendGate } from "../build-intelligence/provider-spend.js";
import { isoWeekKey, type ProviderSpendGate } from "../build-intelligence/spend-ledger.js";
import { createModuleLogger } from "../core/logger.js";
import { LlmSpendRefusedError } from "../llm/errors.js";
import { DataForSeoClient } from "./dataforseo.js";

const logger = createModuleLogger("scheduled-dataforseo");

/** The ledger build id of one scheduled job in one ISO week (UTC). */
export function scheduledRunId(jobName: string, now: Date = new Date()): string {
  return `scheduled:${jobName}:${isoWeekKey(now)}`;
}

/** The client id the ledger counts under: the canonical id, else the database id. */
function ledgerClientId(clientId: string, clientConfig: unknown): string {
  const canonical = (clientConfig as { canonicalClientId?: unknown } | null | undefined)
    ?.canonicalClientId;
  return typeof canonical === "string" && canonical.trim() ? canonical.trim() : clientId;
}

interface SpendingJob {
  clientId: string;
  clientConfig?: unknown;
}
interface LedgerOptions {
  dir?: string;
  now?: () => Date;
}

/** The gate that one scheduled job's calls to `provider` are reserved through. */
export function scheduledSpend(
  provider: Parameters<typeof providerSpendGate>[0],
  job: SpendingJob,
  jobName: string,
  ledger: LedgerOptions = {},
): ProviderSpendGate {
  return providerSpendGate(provider, {
    clientId: ledgerClientId(job.clientId, job.clientConfig),
    buildId: scheduledRunId(jobName, ledger.now?.()),
    ...ledger,
  });
}

/** A DataForSEO client whose every call is reserved before it is sent. */
export function scheduledDataForSeo(
  job: SpendingJob,
  jobName: string,
  ledger: LedgerOptions = {},
): DataForSeoClient {
  return new DataForSeoClient(undefined, scheduledSpend("dataforseo", job, jobName, ledger));
}

type SpendRefusal = BudgetExhaustedError | SpendLedgerIoError | LlmSpendRefusedError;

export function isSpendRefusal(error: unknown): error is SpendRefusal {
  return (
    error instanceof BudgetExhaustedError ||
    error instanceof SpendLedgerIoError ||
    error instanceof LlmSpendRefusedError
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
  if (isSpendRefusal(error)) {
    throw new UnrecoverableError(`${error.code}: ${error.message}. Job stopped: ${progress}`);
  }
}

/** `attemptKey` is what `lastAttempt` knows the entry by; the keyword when absent. */
type CappedKeyword = { keyword: string; priority?: string; attemptKey?: string };

const isRanked = (k: CappedKeyword) => k.priority === "critical" || k.priority === "high";

/** Whether a run of `keywords` needs capScheduledKeywords to choose among them. */
export const overKeywordCap = (keywords: readonly unknown[], max: number): boolean =>
  keywords.length > max;

/**
 * At most `max` entries. At or under the cap the list is returned as it is.
 *
 * Over it, critical and high keywords come first, and inside each group the
 * least recently attempted come first (never attempted before all), so successive
 * runs rotate through the list. When critical and high alone would fill the
 * run, a tenth of it (at least one keyword, if the cap is above one) still goes
 * to the others, so none waits forever. The order returned is the order to
 * check in: a run that a budget refusal cuts short leaves the most recently
 * checked for the next one.
 */
export function rotateKeywords<T extends CappedKeyword>(
  keywords: T[],
  max: number,
  lastAttempt: ReadonlyMap<string, Date>,
): T[] {
  if (!overKeywordCap(keywords, max)) return keywords;
  const at = (k: T) => lastAttempt.get(k.attemptKey ?? k.keyword)?.getTime() ?? 0;
  const oldestFirst = [...keywords].sort((a, b) => at(a) - at(b));
  const ranked = oldestFirst.filter(isRanked);
  const others = oldestFirst.filter((k) => !isRanked(k));
  const shared = max > 1 ? Math.max(1, Math.floor(max / 10)) : 0;
  const forOthers = Math.min(others.length, Math.max(max - ranked.length, shared));
  return [...ranked.slice(0, max - forOthers), ...others.slice(0, forOthers)];
}

/** `rotateKeywords`, naming the dropped keywords in a warning. */
export function capScheduledKeywords<T extends CappedKeyword>(
  keywords: T[],
  max: number,
  context: { clientId: string; jobName: string; setting: string },
  lastAttempt: ReadonlyMap<string, Date> = new Map(),
): T[] {
  if (!overKeywordCap(keywords, max)) return keywords;
  const kept = rotateKeywords(keywords, max, lastAttempt);
  const keptSet = new Set(kept);
  logger.warn(
    {
      ...context,
      checked: kept.length,
      total: keywords.length,
      dropped: keywords.filter((k) => !keptSet.has(k)).map((k) => k.keyword),
    },
    "Keyword cap reached: the dropped keywords are not checked in this run",
  );
  return kept;
}
