/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Which search markets a client's rankings are checked in, and which market a
 * stored ranking belongs to (ADR-0023).
 *
 * A position only means something in the place, language and device it was read
 * in. Two rows with different market keys are never one series: nothing compares
 * them, averages them or alerts on the difference.
 */

import {
  assertClientGeographyV1,
  CLIENT_GEOGRAPHY_SCHEMA,
  type ClientGeographyV1,
  DEFAULT_SEARCH_DEVICE,
  DEFAULT_SEARCH_LANGUAGE,
  declaredMarkets,
  primaryMarket,
  type ResolvedMarket,
  type SearchMarket,
  searchMarketKey,
  usStateCode,
} from "@quantum-l9/bot-interop";
import { type SQL, sql } from "drizzle-orm";
import { schema } from "../core/database/index.js";

/**
 * The market of every ranking stored before migration 0009. The complete history
 * of `main` has one writer of `serp_rankings`, and each version of the request it
 * sent named this location, language and device, so a row without a market key is
 * known to be this market.
 */
export const LEGACY_SEARCH_MARKET: SearchMarket = {
  location_name: "United States",
  language_name: DEFAULT_SEARCH_LANGUAGE,
  device: DEFAULT_SEARCH_DEVICE,
};
export const LEGACY_MARKET_KEY = searchMarketKey(LEGACY_SEARCH_MARKET);

export type ClientSearchMarkets =
  | { status: "resolved"; primary: SearchMarket; others: SearchMarket[]; basis: string }
  | { status: "unresolved"; reason: string };

/** What a client registered before handoffs carried a geography is known to declare. */
function geographyWithoutDeclaration(config: Record<string, unknown>): ClientGeographyV1 {
  const state = typeof config.state === "string" ? usStateCode(config.state) : undefined;
  return {
    schema: CLIENT_GEOGRAPHY_SCHEMA,
    countries: ["US"],
    ...(state ? { primary_state: state } : {}),
    states_served: state ? [state] : [],
    service_areas: [],
    physical_locations: [],
    source_refs: [],
  };
}

const searchMarket = ({ location_name }: ResolvedMarket): SearchMarket => ({
  location_name,
  language_name: DEFAULT_SEARCH_LANGUAGE,
  device: DEFAULT_SEARCH_DEVICE,
});

/** The client's primary market and the others it declared, from its stored config. */
export function clientSearchMarkets(clientConfig: unknown): ClientSearchMarkets {
  const config =
    clientConfig && typeof clientConfig === "object"
      ? (clientConfig as Record<string, unknown>)
      : {};
  let geography: ClientGeographyV1;
  if (config.geography === undefined || config.geography === null) {
    geography = geographyWithoutDeclaration(config);
  } else {
    try {
      assertClientGeographyV1(config.geography);
    } catch (error: unknown) {
      return { status: "unresolved", reason: error instanceof Error ? error.message : "invalid" };
    }
    geography = config.geography;
  }
  const primary = primaryMarket(geography);
  if (primary.status === "unresolved") return primary;
  const [, ...others] = declaredMarkets(geography);
  return {
    status: "resolved",
    primary: searchMarket(primary),
    others: others.map(searchMarket),
    basis: primary.basis,
  };
}

/** The market columns of a stored ranking; all null on a row older than migration 0009. */
export interface StoredMarket {
  marketKey?: string | null;
  locationName?: string | null;
  primaryMarket?: boolean | null;
}

export const storedMarketKey = (row: StoredMarket): string => row.marketKey ?? LEGACY_MARKET_KEY;

export const storedLocationName = (row: StoredMarket): string =>
  row.locationName ?? LEGACY_SEARCH_MARKET.location_name;

/** A provider location as a reader writes it: "Charlotte, North Carolina". */
export function placeLabel(locationName: string): string {
  const parts = locationName.split(",").map((part) => part.trim());
  if (parts.length > 1 && parts.at(-1) === LEGACY_SEARCH_MARKET.location_name) parts.pop();
  return parts.join(", ");
}

/**
 * The key of the client's current primary market: the market of its latest check
 * that was made as the primary one. After a client's market changes, the earlier
 * series stays the headline until the new market has been measured.
 */
export function primaryMarketKeyOf(
  rows: ReadonlyArray<StoredMarket & { checkedAt: Date }>,
): string | null {
  let latest: (StoredMarket & { checkedAt: Date }) | null = null;
  for (const row of rows) {
    if (row.primaryMarket === false) continue;
    if (latest === null || row.checkedAt > latest.checkedAt) latest = row;
  }
  return latest === null ? null : storedMarketKey(latest);
}

/** The rows of the client's current primary market, in the order given. */
export function primaryMarketRows<T extends StoredMarket & { checkedAt: Date }>(
  rows: readonly T[],
): T[] {
  const key = primaryMarketKeyOf(rows);
  return rows.filter((row) => storedMarketKey(row) === key);
}

/** SQL: a ranking row's market key, naming the market of a row that has none. */
export const rankingMarketKeySql = (): SQL<string> =>
  sql<string>`COALESCE(${schema.serpRankings.marketKey}, ${LEGACY_MARKET_KEY})`;

/** SQL: the client's current primary market key (view of migration 0009). */
export const currentPrimaryMarketSql = (clientId: string): SQL =>
  sql`(SELECT market_key FROM reporting.client_primary_market WHERE client_id = ${clientId}::uuid)`;
