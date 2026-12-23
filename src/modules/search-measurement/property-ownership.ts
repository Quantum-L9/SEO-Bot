/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Whether a Search Console property is the client's own.
 *
 * One service account can be a user of every client's property, and the property
 * name comes from a site spec, so the name alone must never decide whose data is
 * read (or, with a write scope, whose property is written). The property's host
 * has to equal the client's domain, its `www.` twin, or a declared alias. Hosts
 * are compared whole: a parent domain, a subdomain or a look-alike suffix is
 * another host. The spec that names the property also names the aliases, so a
 * match by alias is refused when the host belongs to another client's row.
 */

import { and, ne, or, sql } from "drizzle-orm";
import { getDb, schema } from "../../core/database/index.js";
import { bareHost } from "../../services/client-host.js";
import { monitoringTargetFromClient } from "../web-vitals/discoverability-site-spec.js";

export type PropertyOwnership =
  | { owned: true; host: string; via: "domain" | "alias"; coversSubdomains: boolean }
  | { owned: false; reason: string };

const DOMAIN_PROPERTY = "sc-domain:";

/** The host a property names, or null when it is not a form Search Console uses. */
function propertyHost(property: string): { host: string; coversSubdomains: boolean } | null {
  if (property.startsWith(DOMAIN_PROPERTY)) {
    const host = property.slice(DOMAIN_PROPERTY.length).toLowerCase();
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? { host, coversSubdomains: true } : null;
  }
  if (!/^https?:\/\//i.test(property)) return null;
  try {
    const url = new URL(property);
    if (url.username || url.password || url.port) return null;
    return { host: url.hostname, coversSubdomains: false };
  } catch {
    return null;
  }
}

/** The check that needs no database: is the host one the client declares as its own? */
export function propertyOwnership(
  property: string,
  client: { domain: string; config: unknown },
): PropertyOwnership {
  const shown = JSON.stringify(property.slice(0, 200));
  const parsed = propertyHost(property);
  if (!parsed) {
    return {
      owned: false,
      reason: `${shown} is neither a URL-prefix property nor an sc-domain: property`,
    };
  }
  const own = bareHost(client.domain);
  if (own && (parsed.host === own || parsed.host === `www.${own}`)) {
    return { owned: true, via: "domain", ...parsed };
  }
  const { hostAliases } = monitoringTargetFromClient(client.domain, client.config);
  if (hostAliases.includes(parsed.host)) return { owned: true, via: "alias", ...parsed };
  return {
    owned: false,
    reason: `${shown} is not on the client's own domain or a declared alias`,
  };
}

export type HostClaim = { clientId: string; host: string; coversSubdomains: boolean };

/** Whether another client's row holds this host, or a host below it when the property covers those. */
export async function anotherClientOwnsHost(claim: HostClaim): Promise<boolean> {
  const { clients } = schema;
  const bare = claim.host.replace(/^www\./, "");
  const domain = sql`lower(${clients.domain})`;
  const [row] = await getDb()
    .select({ id: clients.id })
    .from(clients)
    .where(
      and(
        ne(clients.id, claim.clientId),
        or(
          sql`${domain} in (${bare}, ${`www.${bare}`})`,
          claim.coversSubdomains ? sql`${domain} like ${`%.${claim.host}`}` : undefined,
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The full check. Use this before any call to Google on a client's behalf. */
export async function verifyPropertyOwnership(
  property: string,
  client: { id: string; domain: string; config: unknown },
  ownedByAnother: (claim: HostClaim) => Promise<boolean> = anotherClientOwnsHost,
): Promise<PropertyOwnership> {
  const result = propertyOwnership(property, client);
  if (!result.owned || result.via === "domain") return result;
  const { host, coversSubdomains } = result;
  if (await ownedByAnother({ clientId: client.id, host, coversSubdomains })) {
    return { owned: false, reason: `the alias ${host} belongs to another registered client` };
  }
  return result;
}
