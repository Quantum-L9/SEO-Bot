/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Local pack and Maps observations (ADR-0026). They have a table of their own, so
 * nothing that reads organic positions can count one of them.
 */

import { type SearchMarket, searchMarketKey } from "@quantum-l9/bot-interop";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import {
  type LocalListing,
  type LocalSurface,
  localStanding,
} from "../../services/local-results.js";

/** Listings kept beside each observation. */
const LISTINGS_KEPT = 10;

export interface LocalClient {
  readonly clientId: string;
  readonly domain: string;
  readonly name?: string;
}

/** The client as its listings are recognised; the name only ever leaves a doubt. */
export async function localClient(clientId: string, domain: string): Promise<LocalClient> {
  const [row] = await getDb()
    .select({ name: schema.clients.name })
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);
  return { clientId, domain, ...(row?.name?.trim() ? { name: row.name } : {}) };
}

/** Store what one surface showed. `listings: null` was not observed: nothing is stored. */
export async function recordLocalVisibility(
  client: LocalClient,
  observed: {
    keyword: string;
    surface: LocalSurface;
    market: SearchMarket;
    primary: boolean;
    listings: readonly LocalListing[] | null;
  },
): Promise<void> {
  if (observed.listings === null) return;
  const standing = localStanding(observed.listings, client);
  await getDb()
    .insert(schema.localVisibility)
    .values({
      clientId: client.clientId,
      keyword: observed.keyword,
      surface: observed.surface,
      marketKey: searchMarketKey(observed.market),
      locationName: observed.market.location_name,
      languageName: observed.market.language_name,
      device: observed.market.device,
      primaryMarket: observed.primary,
      outcome: standing.outcome,
      position: standing.position,
      matchedListing: standing.listing,
      listings: observed.listings.slice(0, LISTINGS_KEPT),
    });
}
