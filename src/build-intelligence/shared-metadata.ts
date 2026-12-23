/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/** The search-result text of routes accepted so far: normalized text to the first route with it. */
export type AcceptedMetadata = Map<string, string>;

/**
 * Two pages with one title or one description cannot be told apart in search
 * results. This is a warning (bot-interop `duplicate-title` and
 * `duplicate-description`): it buys no repair and rejects no copy. The route's own
 * texts are added to `accepted`.
 */
export function sharedMetadataWarnings(
  route: { route_id: string; metadata?: { title?: string; description?: string } },
  accepted: AcceptedMetadata,
): string[] {
  const warnings: string[] = [];
  for (const field of ["title", "description"] as const) {
    const text = (route.metadata?.[field] ?? "").trim().replace(/\s+/g, " ").toLowerCase();
    if (!text) continue;
    const key = `${field}:${text}`;
    const owner = accepted.get(key);
    if (owner === undefined) accepted.set(key, route.route_id);
    else
      warnings.push(`SHARED_METADATA: metadata.${field} repeats the ${field} of route "${owner}"`);
  }
  return warnings;
}
