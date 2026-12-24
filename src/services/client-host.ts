/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * A client's bare host: lower case, no scheme, port, path, trailing dot or
 * leading `www.`. Null when `clients.domain` holds no usable host.
 */
export function bareHost(domain: string): string | null {
  const text = domain.trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    const host = url.hostname
      .toLowerCase()
      .replace(/\.$/, "")
      .replace(/^www\./, "");
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

/**
 * True for an address on Vercel's shared domain: where a site is released until
 * its real domain is attached.
 */
export function isProvisionalHost(domain: string): boolean {
  return bareHost(domain)?.endsWith(".vercel.app") === true;
}

/** `clients.config` key: the provisional addresses a site had before its real one. */
export const FORMER_ADDRESSES_KEY = "former_addresses";

/** One entry of `clients.config.former_addresses`. */
export interface FormerAddress {
  /** Bare host. */
  readonly host: string;
  readonly movedAt: string;
  /** The handoff that moved the site. */
  readonly contractId: string;
}

/** Entries kept. A site moves once; more only after an operator edits the row. */
const MAX_FORMER_ADDRESSES = 5;

/** The stored list with one more entry, bounded; the oldest go first. */
export function withFormerAddress(stored: unknown, address: FormerAddress): unknown[] {
  return [...(Array.isArray(stored) ? stored : []), address].slice(-MAX_FORMER_ADDRESSES);
}

/** The bare hosts in a stored `former_addresses` value; anything malformed is left out. */
export function formerHosts(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((entry) => {
    const host = (entry as { host?: unknown } | null)?.host;
    const bare = typeof host === "string" ? bareHost(host) : null;
    return bare === null ? [] : [bare];
  });
}
