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
 * has to be the client's domain, its `www.` twin, a host below it, or a declared
 * alias. A parent domain or a look-alike suffix is another host.
 *
 * Except for the client's exact domain, the host must also not be another
 * client's: not their domain, not below it, and, for a property that covers
 * subdomains, not above it. Rows with the same canonical client id are one client.
 */

import { getDb, schema } from "../../core/database/index.js";
import { bareHost } from "../../services/client-host.js";
import { monitoringTargetFromClient } from "../web-vitals/discoverability-site-spec.js";

export type PropertyOwnership =
  | {
      owned: true;
      host: string;
      via: "domain" | "subdomain" | "alias";
      coversSubdomains: boolean;
    }
  | { owned: false; reason: string };

const DOMAIN_PROPERTY = "sc-domain:";

const isBelow = (host: string, parent: string) => host.endsWith(`.${parent}`);

/** A bare host name in the form URLs carry it (lower case, punycode), or null. */
function asHost(text: string): string | null {
  if (!text || /[\s/:@?#%\\]/.test(text)) return null;
  try {
    const { hostname } = new URL(`https://${text}`);
    return /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(hostname) ? hostname : null;
  } catch {
    return null;
  }
}

/** The host a property names, or null when it is not a form Search Console uses. */
function propertyHost(property: string): { host: string; coversSubdomains: boolean } | null {
  if (property.startsWith(DOMAIN_PROPERTY)) {
    const host = asHost(property.slice(DOMAIN_PROPERTY.length));
    return host ? { host, coversSubdomains: true } : null;
  }
  if (!/^https?:\/\//i.test(property)) return null;
  try {
    const url = new URL(property);
    // Neither a port nor user information ("user@host") belongs in a property.
    if (url.host !== url.hostname || /^[^/]*\/\/[^/?#\\]*@/.test(property)) return null;
    return { host: url.hostname.replace(/\.$/, ""), coversSubdomains: false };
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
  if (own && isBelow(parsed.host, own)) return { owned: true, via: "subdomain", ...parsed };
  const { hostAliases } = monitoringTargetFromClient(client.domain, client.config);
  if (hostAliases.some((alias) => asHost(alias) === parsed.host)) {
    return { owned: true, via: "alias", ...parsed };
  }
  return {
    owned: false,
    reason: `${shown} is not on the client's own domain or a declared alias`,
  };
}

export type HostClaim = {
  clientId: string;
  /** The claiming client's own bare host: a client above it does not own what lies below it. */
  own: string | null;
  host: string;
  coversSubdomains: boolean;
};

/** Whether the host belongs to a client with another canonical identity. */
export async function anotherClientOwnsHost(claim: HostClaim): Promise<boolean> {
  const { clients } = schema;
  const canonical = (row: { config: unknown }) => {
    const id = (row.config as { canonicalClientId?: unknown } | null)?.canonicalClientId;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  };
  // Compared here, not in SQL: `clients.domain` is free text (scheme, port, unicode).
  const rows = await getDb()
    .select({ id: clients.id, domain: clients.domain, config: clients.config })
    .from(clients);
  const self = rows.find((row) => row.id === claim.clientId);
  const selfCanonical = self ? canonical(self) : null;
  const host = claim.host.replace(/^www\./, "");
  const { own } = claim;
  const withinOwn = own !== null && (host === own || isBelow(host, own));
  return rows.some((row) => {
    if (row.id === claim.clientId) return false;
    if (selfCanonical !== null && canonical(row) === selfCanonical) return false;
    const other = bareHost(row.domain);
    if (other === null) return false;
    if (other === host) return true;
    if (claim.coversSubdomains && isBelow(other, claim.host)) return true;
    // A client above the claimant (an agency hosting it) does not own the claimant's part.
    return isBelow(host, other) && !(withinOwn && isBelow(own, other));
  });
}

/** The full check. Use this before any call to Google on a client's behalf. */
export async function verifyPropertyOwnership(
  property: string,
  client: { id: string; domain: string; config: unknown },
  ownedByAnother: (claim: HostClaim) => Promise<boolean> = anotherClientOwnsHost,
): Promise<PropertyOwnership> {
  const result = propertyOwnership(property, client);
  if (!result.owned) return result;
  const { host, coversSubdomains, via } = result;
  // The exact host of the client's own row cannot be anyone else's.
  if (via === "domain" && !coversSubdomains) return result;
  const own = bareHost(client.domain);
  if (await ownedByAnother({ clientId: client.id, own, host, coversSubdomains })) {
    return { owned: false, reason: `the ${via} ${host} belongs to another registered client` };
  }
  return result;
}
