/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Local results: the pack of businesses Google shows inside an organic result
 * page, and Google Maps. Each is its own surface, and neither is an organic
 * ranking: a business can lead one and be missing from the other (ADR-0026).
 *
 * What is recorded is what was seen. A listing is the client's when its website
 * is the client's domain. A listing that only shares the client's name is
 * `unconfirmed`, never a ranking and never an absence. A surface that was not
 * read is no observation at all, so no row says "absent" for it.
 */

export type LocalSurface = "local_pack" | "maps";

/** One business listing, best first. No phone number or street address is kept. */
export interface LocalListing {
  /** 1 is the first business of the surface. */
  position: number;
  title: string;
  domain: string | null;
  /** Google's id of the business. */
  cid: string | null;
  rating: number | null;
  reviews: number | null;
}

export type LocalOutcome =
  /** The client's listing is there, confirmed by its website. */
  | "ranked"
  /** The surface was shown and no listing can be the client's. */
  | "absent"
  /** Google showed no pack for this search: neither a win nor a loss. */
  | "not_shown"
  /** A listing carries the client's name, but not its website. */
  | "unconfirmed";

export interface LocalStanding {
  outcome: LocalOutcome;
  /** Set only when `ranked`. */
  position: number | null;
  /** The client's listing, or the one that may be. */
  listing: LocalListing | null;
}

const canonicalHost = (value: string): string => value.toLowerCase().replace(/^www\./, "");

function hostOf(item: Record<string, unknown>): string | null {
  if (typeof item.domain === "string" && item.domain) return canonicalHost(item.domain);
  if (typeof item.url !== "string") return null;
  try {
    return canonicalHost(new URL(item.url).hostname);
  } catch {
    return null;
  }
}

const numberOr = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * The listings of one provider item type (`local_pack`, `maps_search`). Paid
 * placements are bought, not ranked, and are left out. Null when the page says
 * the surface is there but no listing of it can be read.
 */
export function readLocalListings(
  items: readonly unknown[],
  itemType: string,
  itemTypes: readonly string[] = [],
): LocalListing[] | null {
  const found = items.filter(
    (item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && (item as { type?: unknown }).type === itemType,
  );
  if (found.length === 0) return itemTypes.includes(itemType) ? null : [];
  const organic = found.filter((item) => item.is_paid !== true);
  const listings = organic.flatMap((item): LocalListing[] => {
    const position = numberOr(item.rank_group);
    if (position === null || typeof item.title !== "string" || !item.title.trim()) return [];
    const rating = (item.rating ?? {}) as { value?: unknown; votes_count?: unknown };
    return [
      {
        position,
        title: item.title.trim(),
        domain: hostOf(item),
        cid: typeof item.cid === "string" ? item.cid : null,
        rating: numberOr(rating.value),
        reviews: numberOr(rating.votes_count),
      },
    ];
  });
  if (listings.length < organic.length) return null;
  return listings.sort((a, b) => a.position - b.position);
}

/** Words that say what kind of company it is, not which one. */
const LEGAL_FORMS = new Set(["llc", "inc", "co", "corp", "ltd", "company", "the", "and", "of"]);

const nameWords = (name: string): string[] =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter((word) => word.length > 0 && !LEGAL_FORMS.has(word));

/** Whether every word of the shorter name is in the longer one. */
function namesOverlap(a: string, b: string): boolean {
  const [short, long] = [nameWords(a), nameWords(b)].sort((x, y) => x.length - y.length);
  if (!short || !long || short.length === 0) return false;
  // One shared word ("Charlotte") is not a name, unless it is the whole of both.
  if (short.length === 1 && long.length > 1) return false;
  return short.every((word) => long.includes(word));
}

const sameSite = (listed: string | null, domain: string): boolean =>
  listed !== null && (listed === domain || listed.endsWith(`.${domain}`));

/** Where the client stands among the listings of a surface that was read. */
export function localStanding(
  listings: readonly LocalListing[],
  client: { domain: string; name?: string },
): LocalStanding {
  if (listings.length === 0) return { outcome: "not_shown", position: null, listing: null };
  const domain = canonicalHost(client.domain);
  const own = listings.find((listing) => sameSite(listing.domain, domain));
  if (own) return { outcome: "ranked", position: own.position, listing: own };
  const { name } = client;
  const maybe = name ? listings.find((listing) => namesOverlap(listing.title, name)) : undefined;
  return maybe
    ? { outcome: "unconfirmed", position: null, listing: maybe }
    : { outcome: "absent", position: null, listing: null };
}
