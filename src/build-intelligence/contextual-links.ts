/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Links inside body copy (bot-interop 1.11.0): which words of a finished route
 * link to a page the contract wants linked in context.
 *
 * The writer is asked for a sentence that names the target page and gives those
 * words as the link's anchor. It is never asked for a position: positions are
 * found here, in the exact text that was accepted, so a later deterministic
 * edit cannot leave one pointing at the wrong words. When the writer's anchor
 * is not in the copy, the copy may still name the page in other words — its
 * query, its path or a subject only that page owns — and those are used.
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
 * send the reader to a page the words do not describe, so it is left out.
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
    (phrase) => phrase !== "" && !claimedElsewhere.has(normalized(phrase)),
  );
}

const usableAnchor = (phrase: string): boolean =>
  !isGenericAnchorText(phrase) && wordCount(phrase) <= AUTHORED_ANCHOR_TEXT_MAX_WORDS;

/** The copy's own spelling of `phrase`, when the text says it exactly once. */
function spellingIn(text: string, phrase: string): { anchor: string; span: AnchorSpan } | null {
  const wanted = phrase.trim();
  // Same length only: a character that changes length in lower case would shift every index.
  const lower = text.toLowerCase();
  if (lower.length !== text.length) {
    const exact = anchorSpans(text, wanted);
    return exact.length === 1 && exact[0] ? { anchor: wanted, span: exact[0] } : null;
  }
  const spans = anchorSpans(lower, wanted.toLowerCase());
  const span = spans[0];
  if (spans.length !== 1 || span === undefined) return null;
  return { anchor: text.slice(span.start, span.end), span };
}

/** Every route id the contract knows: its own routes, and every page it asks one to link to. */
export function knownRouteIds(siteRoutes: readonly PageContentContractRoute[]): Set<string> {
  return new Set(
    siteRoutes.flatMap((route) => [
      route.route_id,
      ...route.internal_link_requirements.map((link) => link.target_route_id),
    ]),
  );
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
 * What is wrong with a draft's links, as repair evidence. Empty for a contract
 * without placements whose anchors all say something.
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
  const pathOf = new Map(siteRoutes.map((candidate) => [candidate.route_id, candidate.path]));
  const findings = unbound.map(
    (target) =>
      `CONTEXTUAL_LINK: the body copy never names route ${JSON.stringify(target)} ` +
      `(${pathOf.get(target) ?? "unknown path"}; ${purposeOf.get(target) ?? ""}). In one paragraph or list item ` +
      `of a section that is not a form, a call to action or the FAQ, write a natural sentence that names that ` +
      `page's subject once in at most ${AUTHORED_ANCHOR_TEXT_MAX_WORDS} words, and give exactly those words as ` +
      `the anchor_text of its internal_links entry`,
  );
  const generic = internalLinkFaults({
    route: { ...route, contextual_links: links },
    requirements: contractRoute.internal_link_requirements,
    route_ids: knownRouteIds(siteRoutes),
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
 * or to a target already listed. Removal only; the first usable entry of a
 * repeated target stays.
 */
export function dropImpossibleLinks(
  route: StructuredContentRoute,
  siteRouteIds: ReadonlySet<string>,
): StructuredContentRoute {
  const kept = new Map<string, StructuredContentRoute["internal_links"][number]>();
  for (const link of route.internal_links) {
    const target = link.target_route_id;
    if (target === route.route_id || !siteRouteIds.has(target)) continue;
    const earlier = kept.get(target);
    if (
      earlier === undefined ||
      (isGenericAnchorText(earlier.anchor_text) && !isGenericAnchorText(link.anchor_text))
    )
      kept.set(target, link);
  }
  return { ...route, internal_links: [...kept.values()] };
}
