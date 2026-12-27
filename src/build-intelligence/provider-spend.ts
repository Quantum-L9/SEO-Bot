/* L9_META
 * layer: module
 * role: build_intelligence_spend
 * status: active
 */

/**
 * DataForSEO spend accounting for one build, on the same ledger and ceilings
 * as the direct DeepSeek client (campaign 10 build economics). Every HTTP call
 * is reserved at its price-table estimate before it is sent, retries included;
 * a refusal is a BudgetExhaustedError and nothing is dispatched. The
 * provider-reported cost is settled after the response for the build summary.
 */

import { getConfig } from "../core/config.js";
import type { DataForSeoSpendGate } from "../services/dataforseo.js";
import { BudgetExhaustedError, SpendLedgerIoError } from "./deepseek-llm.js";
import { siteSpendIds } from "./site-spend-ids.js";
import {
  type DirectSpendCeilings,
  defaultSpendLedgerDir,
  reserveDirectSpendEntry,
  settleDirectSpend,
  spendRefusalMessage,
} from "./spend-ledger.js";

/** The daemon's configured ceilings, the same ones the direct DeepSeek client enforces. */
export function configuredSpendCeilings(): DirectSpendCeilings {
  const config = getConfig();
  return {
    monthlyUsd: config.DEFAULT_CLIENT_MONTHLY_BUDGET,
    weeklyUsd: config.DEFAULT_CLIENT_WEEKLY_CEILING,
    globalMonthlyUsd: config.GLOBAL_MONTHLY_HARD_CEILING,
    dailyUsd: config.DAILY_SPEND_CAP,
  };
}

export function dataForSeoSpendGate(input: {
  clientId: string;
  buildId: string;
  ceilings?: DirectSpendCeilings;
  dir?: string;
  now?: () => Date;
  siteIds?: (clientId: string) => Promise<readonly string[]>;
}): DataForSeoSpendGate {
  const dir = input.dir ?? defaultSpendLedgerDir();
  const now = input.now ?? (() => new Date());
  return {
    async reserve(endpoint, estimatedUsd) {
      let result: ReturnType<typeof reserveDirectSpendEntry>;
      try {
        result = reserveDirectSpendEntry({
          dir,
          clientId: input.clientId,
          siteIds: await (input.siteIds ?? siteSpendIds)(input.clientId),
          buildId: input.buildId,
          usd: estimatedUsd,
          ceilings: input.ceilings ?? configuredSpendCeilings(),
          now: now(),
          provider: "dataforseo",
          operation: endpoint,
        });
      } catch (error) {
        throw new SpendLedgerIoError(
          `Direct spend ledger I/O failed for DataForSEO ${endpoint} (${
            error instanceof Error ? error.message : String(error)
          }); not dispatched`,
        );
      }
      if ("refused" in result) {
        throw new BudgetExhaustedError(
          `${spendRefusalMessage(result.refused, input.clientId, input.buildId)} (DataForSEO ${endpoint})`,
        );
      }
      return result.entryId;
    },
    settle(reservationId, reportedUsd) {
      try {
        settleDirectSpend({
          dir,
          entryId: reservationId,
          usd: reportedUsd,
          basis: "provider_reported",
          now: now(),
        });
      } catch {
        // An unsettled call shows as such in the summary; the response stands.
      }
    },
  };
}
