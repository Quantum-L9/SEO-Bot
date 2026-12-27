/* L9_META
 * layer: module
 * role: build_intelligence_spend
 * status: active
 */

/**
 * Every id one site's spend is recorded under.
 *
 * The spend ledger knows a site by the id its caller has: AI calls of the SEO modules use the
 * database id, builds and scheduled DataForSEO jobs the canonical id Website-Bot gave it. The
 * per-site limits are on the site, so a reservation counts all of its ids. They are looked up
 * for each call and nothing on the ledger is rewritten: spend from before a site was registered
 * counts from the first call after it.
 */

import { or, sql } from "drizzle-orm";
import { getDb, schema } from "../core/database/index.js";

/**
 * Throws when the database does not answer. The caller must then refuse the call: with an
 * unknown second id the site would get a second allowance.
 */
export async function siteSpendIds(clientId: string): Promise<string[]> {
  const databaseId = sql`${schema.clients.id}::text`;
  const canonicalId = sql<
    string | null
  >`nullif(trim(${schema.clients.config}->>'canonicalClientId'), '')`;
  const rows = await getDb()
    .select({ databaseId: sql<string>`${databaseId}`, canonicalId })
    .from(schema.clients)
    .where(or(sql`${databaseId} = ${clientId}`, sql`${canonicalId} = ${clientId}`));
  // A build runs before its site has a row: then the id it was sent is the only one.
  const ids = [clientId, ...rows.flatMap((row) => [row.databaseId, row.canonicalId])];
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}
