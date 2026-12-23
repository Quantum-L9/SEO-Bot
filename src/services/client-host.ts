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
