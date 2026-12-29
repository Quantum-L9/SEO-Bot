/* L9_META
 * layer: module
 * role: build_intelligence_spend
 * status: active
 */

/**
 * DataForSEO and Perplexity spend accounting for one run, on the same ledger and ceilings
 * as the direct DeepSeek client (campaign 10 build economics). Every HTTP call
 * is reserved at its price-table estimate before it is sent, retries included;
 * a refusal is a BudgetExhaustedError and nothing is dispatched. The
 * provider-reported cost is settled after the response for the build summary.
 */

import { getConfig } from "../core/config.js";
import { BudgetExhaustedError, SpendLedgerIoError } from "./deepseek-llm.js";
import { siteSpendIds } from "./site-spend-ids.js";
import {
  type DirectSpendCeilings,
  defaultSpendLedgerDir,
  type ProviderSpendGate,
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

const PROVIDER_NAMES = { dataforseo: "DataForSEO", perplexity: "Perplexity" } as const;

interface SpendGateInput {
  clientId: string;
  buildId: string;
  ceilings?: DirectSpendCeilings;
  dir?: string;
  now?: () => Date;
  siteIds?: (clientId: string) => Promise<readonly string[]>;
}

export const dataForSeoSpendGate = (input: SpendGateInput): ProviderSpendGate =>
  providerSpendGate("dataforseo", input);

export function providerSpendGate(
  provider: keyof typeof PROVIDER_NAMES,
  input: SpendGateInput,
): ProviderSpendGate {
  const name = PROVIDER_NAMES[provider];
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
          provider,
          operation: endpoint,
        });
      } catch (error) {
        throw new SpendLedgerIoError(
          `Direct spend ledger I/O failed for ${name} ${endpoint} (${
            error instanceof Error ? error.message : String(error)
          }); not dispatched`,
        );
      }
      if ("refused" in result) {
        throw new BudgetExhaustedError(
          `${spendRefusalMessage(result.refused, input.clientId, input.buildId)} (${name} ${endpoint})`,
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
