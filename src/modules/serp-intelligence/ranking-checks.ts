/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The checks of one ranking run: which keyword in which market.
 *
 * A declared market never adds a paid call. A run makes as many checks as it did
 * when every client had one market: one per keyword, up to
 * SERP_MAX_KEYWORDS_PER_RUN. When a client declares further markets, a quarter of
 * those checks rotates through them, so more markets mean a slower rotation. A run
 * of a single check has no quarter to give: it goes to them every fourth day.
 */

import { type SearchMarket, searchMarketKey } from "@quantum-l9/bot-interop";
import type { ClientSearchMarkets } from "../../services/search-markets.js";
import type { TargetKeyword } from "../../types/index.js";

export interface RankingCheck extends TargetKeyword {
  readonly market: SearchMarket;
  /** Whether this is the client's primary market. */
  readonly primary: boolean;
  /** What the check is remembered by between runs. */
  readonly attemptKey: string;
}

const OTHER_MARKETS_SHARE = 4;
const DAY_MS = 86_400_000;

const check = (keyword: TargetKeyword, market: SearchMarket, primary: boolean): RankingCheck => ({
  ...keyword,
  market,
  primary,
  // The bare keyword for the primary market, as attempts were stored before.
  attemptKey: primary ? keyword.keyword : `${keyword.keyword}\n${searchMarketKey(market)}`,
});

export interface RankingCheckPlan {
  readonly primary: RankingCheck[];
  readonly others: RankingCheck[];
  /** Checks of the run that go to the primary market, and to the others. */
  readonly primarySlots: number;
  readonly otherSlots: number;
}

export function planRankingChecks(
  keywords: readonly TargetKeyword[],
  markets: Extract<ClientSearchMarkets, { status: "resolved" }>,
  cap: number,
  now: Date = new Date(),
): RankingCheckPlan {
  const primary = keywords.map((k) => check(k, markets.primary, true));
  // Keyword by keyword, so the first keyword is seen in every market before the second.
  const others = keywords.flatMap((k) => markets.others.map((market) => check(k, market, false)));
  const slots = Math.min(cap, keywords.length);
  const otherMarketsDay = Math.floor(now.getTime() / DAY_MS) % OTHER_MARKETS_SHARE === 0;
  const share =
    slots > 1 ? Math.max(1, Math.floor(slots / OTHER_MARKETS_SHARE)) : otherMarketsDay ? slots : 0;
  const otherSlots = Math.min(others.length, share);
  return { primary, others, primarySlots: slots - otherSlots, otherSlots };
}
