import { CONTENT_SLOTS } from "./content-rules.js";
import type { LinkPlacement } from "./internal-links.js";
import type { ContentSlot } from "./website-intelligence.js";

/* ------------------------------------------------------------------ */
/* SEOContentBlueprint request: route identity and available slots    */
/* ------------------------------------------------------------------ */

/**
 * One route of a SEOContentBlueprint request (Website-Bot to SEO-Bot).
 *
 * SEO-Bot does not consume the WebsiteBuildBlueprint. It receives route
 * identity, and (from bot-interop 1.5.0) the content slots
 * the route's sections can present.
 */
export interface SEOContentBlueprintRequestRoute {
  route_id: string;
  path: string;
  purpose: string;
  /** Keywords from the spec cluster whose target_page equals this route path. */
  keywords?: string[];
  /**
   * The content slots this route can present: every slot some section of the
   * route renders. Each requirement SEO-Bot writes for the route must target
   * only these slots. Absent means the requester did not say (a requester
   * built before this field existed), and target_slots stay unconstrained.
   * Present and empty means the route can present no requirement slot.
   */
  available_slots?: ContentSlot[];
  /**
   * 1.11.0: where this route can present an internal link. Absent means the
   * requester did not say, and SEO-Bot asks for no link inside the copy.
   */
  link_placements?: LinkPlacement[];
  /** 1.11.0: `false` when the page is kept out of search. Absent means indexable. */
  indexable?: boolean;
}

/**
 * Validation errors for an `available_slots` value: an array of canonical
 * content slots, each named once. `undefined` is valid (field absent).
 */
export function availableSlotsErrors(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ["available_slots must be an array of content slots"];
  const errors: string[] = [];
  const known = new Set<string>(CONTENT_SLOTS);
  const seen = new Set<string>();
  for (const [index, slot] of value.entries()) {
    if (typeof slot !== "string" || !known.has(slot)) {
      errors.push(`available_slots[${index}] is not a content slot: ${String(slot)}`);
      continue;
    }
    if (seen.has(slot)) errors.push(`available_slots[${index}] repeats ${slot}`);
    seen.add(slot);
  }
  return errors;
}

/**
 * The target slots of a requirement that the route cannot present, in the
 * order given. Empty when every target slot is available, or when
 * `availableSlots` is undefined (the requester did not constrain the route).
 */
export function unavailableTargetSlots(
  targetSlots: readonly ContentSlot[],
  availableSlots: readonly ContentSlot[] | undefined,
): ContentSlot[] {
  if (availableSlots === undefined) return [];
  const available = new Set<ContentSlot>(availableSlots);
  return targetSlots.filter((slot) => !available.has(slot));
}

/**
 * `slots` deduplicated and in canonical CONTENT_SLOTS order, so a request
 * built from the same sections is byte-stable.
 */
export function canonicalSlotOrder(slots: Iterable<ContentSlot>): ContentSlot[] {
  const present = new Set<ContentSlot>(slots);
  return CONTENT_SLOTS.filter((slot) => present.has(slot));
}
