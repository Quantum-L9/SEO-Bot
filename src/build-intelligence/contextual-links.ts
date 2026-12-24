/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Links inside body copy (bot-interop 1.12.0): which words of a finished route
 * link to a page the contract wants linked in context.
 *
 * The writer is asked for a sentence that names the target page and gives those
 * words as the link's anchor. It is never asked for a position: positions are
 * found here, in the exact text that was accepted, so a later deterministic
 * edit cannot leave one pointing at the wrong words. When the writer's anchor
 * is not in the copy, the copy may still name the page in a phrase of its own —
 * its query, its path or a subject only that page owns — and that is used. Ordinary
 * words are never enough: "tell us about your dock" does not name /about, and
 * "ask anyone about us" does not name /about-us.
 * Nothing here writes or changes copy. A target the copy never names is a
 * finding, and goes to the route's one bounded repair.
 */

import {
  type AnchorSpan,
  AUTHORED_ANCHOR_TEXT_MAX_WORDS,
  anchorSpans,
  type ContextualLink,
  internalLinkFaults,
  isGenericAnchorText,
  type PageContentContractRoute,
  type StructuredContentRoute,
} from "@quantum-l9/bot-interop";
import { isFaqContractSection, isFunctionalContractSection } from "./claim-grounding.js";
import { queryTerms } from "./content-duplication.js";

type SectionContract = PageContentContractRoute["sections"][number];

/** Whether a section's prose can carry a link: not a form, a CTA band, a map or an FAQ list. */
export function carriesContextualLinks(section: SectionContract): boolean {
  return !isFunctionalContractSection(section) && !isFaqContractSection(section);
}

/** The contract's targets that must be linked inside the copy. */
export function contextualTargets(contractRoute: PageContentContractRoute): string[] {
  return contractRoute.internal_link_requirements
    .filter((requirement) => requirement.placement === "contextual")
    .map((requirement) => requirement.target_route_id);
}

interface CopyPlace {
  section_id: string;
  block_index: number;
  item_index?: number;
  text: string;
}

/**
 * Every text a link may sit in. The opening section comes last: it carries the
 * page's own promise and its call to action, which a link would compete with.
 */
function linkablePlaces(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
): CopyPlace[] {
  const linkable = new Set(
    contractRoute.sections.filter(carriesContextualLinks).map((section) => section.section_id),
  );
  const [opening, ...rest] = route.sections;
  const ordered = opening === undefined ? [] : [...rest, opening];
  return ordered
    .filter((section) => linkable.has(section.section_id))
    .flatMap((section) =>
      section.blocks.flatMap((block, block_index): CopyPlace[] => {
        const at = { section_id: section.section_id, block_index };
        if (block.kind === "quote") return [];
        if (block.kind === "paragraph") return [{ ...at, text: block.text }];
        return block.items.map((text, item_index) => ({ ...at, item_index, text }));
      }),
    );
}

const wordCount = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;
const normalized = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, " ");

/** The path as a phrase: `/services/crm-transformation` reads "crm transformation". */
function pathPhrase(path: string): string {
  return (path.split("/").filter(Boolean).at(-1) ?? "").replace(/[-_]+/g, " ").trim();
}

/** Every phrase one route claims as its subject. */
function subjectPhrases(route: PageContentContractRoute): string[] {
  const context = route.search_context;
  return [
    context.primary_query,
    pathPhrase(route.path),
    ...context.supporting_queries,
    ...context.entities,
    ...context.topics,
  ];
}

/**
 * Phrases that name the target page and no other. Its own query and path come
 * first. A subject another route also claims (the business name, "AI") would
 * send the reader to a page the words do not describe, so it is left out, and
 * so is a phrase with fewer than two words of substance ("about us", "our work").
 */
function phrasesNaming(
  target: PageContentContractRoute,
  siteRoutes: readonly PageContentContractRoute[],
): string[] {
  const claimedElsewhere = new Set(
    siteRoutes
      .filter((route) => route.route_id !== target.route_id)
      .flatMap(subjectPhrases)
      .map(normalized),
  );
  return subjectPhrases(target).filter(
    (phrase) => queryTerms(phrase).size > 1 && !claimedElsewhere.has(normalized(phrase)),
  );
}

/** One word names a page only when it is a name: "RevOps", not "contact". */
const usableAnchor = (phrase: string): boolean =>
  !isGenericAnchorText(phrase) &&
  wordCount(phrase) <= AUTHORED_ANCHOR_TEXT_MAX_WORDS &&
  (wordCount(phrase) > 1 || /\p{Lu}/u.test(phrase));

/**
 * The copy's own spelling of `phrase`, when the text says it exactly once. A
 * single word must be written as given: the label "Contact" is not the
 * "contact" in "one contact on site".
 */
function spellingIn(text: string, phrase: string): { anchor: string; span: AnchorSpan } | null {
  const wanted = phrase.trim();
  // Same length only: a character that changes length in lower case would shift every index.
  const lower = text.toLowerCase();
  if (lower.length !== text.length || wordCount(wanted) === 1) {
    const exact = anchorSpans(text, wanted);
    return exact.length === 1 && exact[0] ? { anchor: wanted, span: exact[0] } : null;
  }
  const spans = anchorSpans(lower, wanted.toLowerCase());
  const span = spans[0];
  if (spans.length !== 1 || span === undefined) return null;
  return { anchor: text.slice(span.start, span.end), span };
}

/**
 * Every route the contract knows, with its path: its own routes, and every page
 * it asks one to link to, whose path it may not state.
 */
export function knownRoutes(
  siteRoutes: readonly PageContentContractRoute[],
): Map<string, string | undefined> {
  const known = new Map<string, string | undefined>();
  for (const link of siteRoutes.flatMap((route) => route.internal_link_requirements))
    known.set(link.target_route_id, undefined);
  for (const route of siteRoutes) known.set(route.route_id, route.path);
  return known;
}

/** Contextual targets no copy can carry, because the page has no section of prose. */
export function unplaceableTargets(contractRoute: PageContentContractRoute): string[] {
  return contractRoute.sections.some(carriesContextualLinks)
    ? []
    : contextualTargets(contractRoute);
}

export interface ContextualLinkBinding {
  links: ContextualLink[];
  /** Targets the copy never names in words that can carry a link. */
  unbound: string[];
}

/** Find, for every contextual target of the contract, the words that link to it. */
export function bindContextualLinks(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  siteRoutes: readonly PageContentContractRoute[],
): ContextualLinkBinding {
  const places = linkablePlaces(route, contractRoute);
  const taken = new Map<CopyPlace, AnchorSpan[]>();
  const links: ContextualLink[] = [];
  const unbound: string[] = [];

  const bind = (targetId: string, phrase: string): boolean => {
    for (const place of places) {
      const found = spellingIn(place.text, phrase);
      if (found === null) continue;
      const others = taken.get(place) ?? [];
      const { span } = found;
      if (others.some((other) => span.start < other.end && other.start < span.end)) continue;
      taken.set(place, [...others, span]);
      links.push({
        section_id: place.section_id,
        block_index: place.block_index,
        ...(place.item_index === undefined ? {} : { item_index: place.item_index }),
        target_route_id: targetId,
        anchor_text: found.anchor,
      });
      return true;
    }
    return false;
  };

  for (const targetId of contextualTargets(contractRoute)) {
    const target = siteRoutes.find((candidate) => candidate.route_id === targetId);
    const authored = route.internal_links
      .filter((link) => link.target_route_id === targetId)
      .map((link) => link.anchor_text);
    const candidates = [...authored, ...(target ? phrasesNaming(target, siteRoutes) : [])].filter(
      usableAnchor,
    );
    if (!candidates.some((phrase) => bind(targetId, phrase))) unbound.push(targetId);
  }
  return { links, unbound };
}

/**
 * What is wrong with a draft's links, as repair evidence. Always empty for a
 * contract that states no placement.
 */
export function contextualLinkFindings(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  siteRoutes: readonly PageContentContractRoute[],
): string[] {
  const { links, unbound } = bindContextualLinks(route, contractRoute, siteRoutes);
  const purposeOf = new Map(
    contractRoute.internal_link_requirements.map((link) => [link.target_route_id, link.purpose]),
  );
  const site = knownRoutes(siteRoutes);
  const findings = unbound.map(
    (target) =>
      `CONTEXTUAL_LINK: the body copy never names route ${JSON.stringify(target)} ` +
      `(${site.get(target) ?? "unknown path"}; ${purposeOf.get(target) ?? ""}). In one paragraph or list item ` +
      `of a section that is not a form, a call to action or the FAQ, write a natural sentence that names that ` +
      `page's subject once in two to ${AUTHORED_ANCHOR_TEXT_MAX_WORDS} words, and give exactly those words as ` +
      `the anchor_text of its internal_links entry`,
  );
  const generic = internalLinkFaults({
    route: { ...route, contextual_links: links },
    requirements: contractRoute.internal_link_requirements,
    site,
  }).filter((fault) => fault.code === "GENERIC_ANCHOR");
  for (const fault of generic) {
    findings.push(
      `GENERIC_ANCHOR: the internal link to route ${JSON.stringify(fault.target_route_id)} has an ` +
        `anchor_text that does not say where it leads; name that page's subject instead`,
    );
  }
  return findings;
}

/** The sealed form of an accepted route: the same copy, with its contextual links located. */
export function withContextualLinks(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  siteRoutes: readonly PageContentContractRoute[],
): StructuredContentRoute {
  const { links } = bindContextualLinks(route, contractRoute, siteRoutes);
  return links.length > 0 ? { ...route, contextual_links: links } : route;
}

/**
 * Remove links no page can keep: to itself, to a route the site does not have,
 * or to a target already listed. Removal only. Of a repeated target, the entry
 * whose words a sentence that can carry a link says stays, then one that names
 * its page, then the first.
 */
export function dropImpossibleLinks(
  route: StructuredContentRoute,
  contractRoute: PageContentContractRoute,
  site: ReadonlyMap<string, string | undefined>,
): StructuredContentRoute {
  const places = linkablePlaces(route, contractRoute);
  const worth = (anchor: string): number => {
    if (!usableAnchor(anchor)) return 0;
    return places.some((place) => spellingIn(place.text, anchor) !== null) ? 2 : 1;
  };
  const kept = new Map<string, StructuredContentRoute["internal_links"][number]>();
  for (const link of route.internal_links) {
    const target = link.target_route_id;
    if (target === route.route_id || !site.has(target)) continue;
    const earlier = kept.get(target);
    if (earlier === undefined || worth(link.anchor_text) > worth(earlier.anchor_text))
      kept.set(target, link);
  }
  return { ...route, internal_links: [...kept.values()] };
}
