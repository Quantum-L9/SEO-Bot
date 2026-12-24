import { AUTHORED_ANCHOR_TEXT_MAX_WORDS } from "./converged-rules.js";
import type { ContentBlock, StructuredContentRoute } from "./website-intelligence.js";

/**
 * Internal links: where a link may sit, how a link in body copy is located, and
 * what a site's link graph looks like. Added in 1.12.0.
 *
 * SEO-Bot decides which pages link to which and in whose words. Website-Bot
 * compiles those links. Both use the functions here, so a link that one side
 * accepts is found in the same place by the other. Everything is pure: no I/O,
 * no model, no clock.
 */

/** `contextual`: inside a sentence of the body copy. `related`: in the page's list of links. */
export const LINK_PLACEMENTS = ["contextual", "related"] as const;
export type LinkPlacement = (typeof LINK_PLACEMENTS)[number];

/** One link inside body copy. The block's text is untouched; the anchor is found in it. */
export interface ContextualLink {
  section_id: string;
  /** Index into the section's `blocks`. */
  block_index: number;
  /** Index into `items`, for a bullets or steps block. Absent for a paragraph. */
  item_index?: number;
  target_route_id: string;
  /** The exact words of the copy that become the link. */
  anchor_text: string;
}

/**
 * Validation errors for a `link_placements` value. `undefined` is valid (field
 * absent). `related` is always one of them: a page that carries links can list
 * them, and a link that does not fit in the copy needs that place.
 */
export function linkPlacementsErrors(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ["link_placements must be an array"];
  const errors: string[] = [];
  const known = new Set<string>(LINK_PLACEMENTS);
  const seen = new Set<string>();
  for (const [index, placement] of value.entries()) {
    if (typeof placement !== "string" || !known.has(placement)) {
      errors.push(`link_placements[${index}] is not a link placement: ${String(placement)}`);
      continue;
    }
    if (seen.has(placement)) errors.push(`link_placements[${index}] repeats ${placement}`);
    seen.add(placement);
  }
  if (!seen.has("related")) errors.push("link_placements must include related");
  return errors;
}

/* ------------------------------------------------------------------ */
/* Anchor text                                                        */
/* ------------------------------------------------------------------ */

/** Anchors that say nothing about the page they lead to. Matched whole, never as part of a phrase. */
export const GENERIC_ANCHOR_TEXTS: readonly string[] = [
  "click here",
  "click",
  "details",
  "discover more",
  "explore",
  "find out more",
  "go",
  "here",
  "learn more",
  "link",
  "more",
  "more details",
  "more information",
  "our page",
  "our services",
  "page",
  "read more",
  "see more",
  "services",
  "this",
  "this link",
  "this page",
  "view more",
  "website",
];

const GENERIC_ANCHORS: ReadonlySet<string> = new Set(GENERIC_ANCHOR_TEXTS);

/** Lower case, one space between words, punctuation at either end removed. */
function normalizeAnchor(anchor: string): string {
  return anchor
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+/u, "").replace(/[^\p{L}\p{N}]+$/u, ""))
    .filter(Boolean)
    .join(" ");
}

/** Whether an anchor tells a reader nothing about its target. A blank anchor is generic. */
export function isGenericAnchorText(anchor: string): boolean {
  const normalized = normalizeAnchor(anchor);
  return normalized === "" || GENERIC_ANCHORS.has(normalized);
}

/**
 * Whether a related link's anchor says nothing about its page. "Services" does
 * say it when the page is `/services`: that is the page's own name.
 */
function saysNothing(anchor: string, targetPath: string | undefined): boolean {
  if (!isGenericAnchorText(anchor)) return false;
  const own = normalizeAnchor(
    (targetPath?.split("/").filter(Boolean).at(-1) ?? "").replace(/[-_]+/g, " "),
  );
  return own === "" || !` ${normalizeAnchor(anchor)} `.includes(` ${own} `);
}

const WORD_CHARACTER = /[\p{L}\p{M}\p{N}_]/u;
const OPENS_WITHIN_WORD = /[\p{L}\p{M}\p{N}_][-\u2010\u2011]?$/u;
const CLOSES_WITHIN_WORD = /^[-\u2010\u2011]?[\p{L}\p{M}\p{N}_]/u;

/** Where an anchor sits in one text: half-open, in UTF-16 units. */
export interface AnchorSpan {
  start: number;
  end: number;
}

/**
 * Every place `anchor` appears in `text` as whole words, exactly as written.
 * Part of a hyphenated word is not a whole word: "non-CRM-based" does not say "CRM".
 * Matching is case-sensitive because the anchor must be the copy's own words.
 */
export function anchorSpans(text: string, anchor: string): AnchorSpan[] {
  if (anchor.trim() === "" || anchor !== anchor.trim()) return [];
  const spans: AnchorSpan[] = [];
  let from = 0;
  while (from <= text.length - anchor.length) {
    const start = text.indexOf(anchor, from);
    if (start === -1) break;
    const end = start + anchor.length;
    const before = text.slice(Math.max(0, start - 3), start);
    const after = text.slice(end, end + 3);
    const opensWord = WORD_CHARACTER.test(anchor.charAt(0));
    const closesWord = WORD_CHARACTER.test(anchor.charAt(anchor.length - 1));
    if (
      !(opensWord && OPENS_WITHIN_WORD.test(before)) &&
      !(closesWord && CLOSES_WITHIN_WORD.test(after))
    ) {
      spans.push({ start, end });
    }
    from = start + 1;
  }
  return spans;
}

/** The text a contextual link points into, or undefined when that place cannot carry a link. */
export function contextualLinkText(
  route: Pick<StructuredContentRoute, "sections">,
  link: Pick<ContextualLink, "section_id" | "block_index" | "item_index">,
): string | undefined {
  const section = route.sections.find((candidate) => candidate.section_id === link.section_id);
  const block: ContentBlock | undefined = section?.blocks[link.block_index];
  if (block === undefined) return undefined;
  // A quote is someone else's words: a link inside it would put our words in their mouth.
  if (block.kind === "quote") return undefined;
  if (block.kind === "paragraph") return link.item_index === undefined ? block.text : undefined;
  return link.item_index === undefined ? undefined : block.items[link.item_index];
}

/* ------------------------------------------------------------------ */
/* Package validation                                                 */
/* ------------------------------------------------------------------ */

export type InternalLinkFaultCode =
  | "MISSING_REQUIRED_LINK"
  | "MISSING_CONTEXTUAL_LINK"
  | "UNKNOWN_TARGET"
  | "SELF_LINK"
  | "DUPLICATE_LINK"
  | "UNREQUESTED_LINK"
  | "GENERIC_ANCHOR"
  | "ANCHOR_TOO_LONG"
  | "ANCHOR_NOT_IN_PLACE"
  | "ANCHOR_AMBIGUOUS"
  | "ANCHOR_OVERLAP";

export interface InternalLinkFault {
  code: InternalLinkFaultCode;
  route_id: string;
  target_route_id: string;
  detail: string;
}

export interface InternalLinkRequirement {
  target_route_id: string;
  placement?: LinkPlacement;
}

/**
 * Compare one content route's links with the contract that asked for them.
 *
 * `internal_links` is the page's list of links; `contextual_links` are links in
 * its body copy. A requirement without `placement` predates 1.12.0 and is met
 * by either. The list may hold a link the contract does not name (a page that
 * summarizes another must link to it); the copy may not, because only the plan
 * decides what a page sends its reader to in mid-sentence.
 *
 * An anchor that says nothing is a fault only where the requirement states a
 * placement, so a contract from before 1.12.0 is judged as it was then.
 */
export function internalLinkFaults(args: {
  route: Pick<
    StructuredContentRoute,
    "route_id" | "sections" | "internal_links" | "contextual_links"
  >;
  requirements: readonly InternalLinkRequirement[];
  /** Every route of the site: its id, and its path where the caller knows it. */
  site: ReadonlyMap<string, string | undefined>;
}): InternalLinkFault[] {
  const { route, requirements } = args;
  const faults: InternalLinkFault[] = [];
  const add = (code: InternalLinkFaultCode, target: string, detail: string) =>
    faults.push({ code, route_id: route.route_id, target_route_id: target, detail });

  const requested = new Map(requirements.map((entry) => [entry.target_route_id, entry]));
  const listed = new Set<string>();
  for (const link of route.internal_links) {
    const target = link.target_route_id;
    if (target === route.route_id) add("SELF_LINK", target, "the page links to itself");
    else if (!args.site.has(target)) add("UNKNOWN_TARGET", target, "no such route");
    if (listed.has(target)) add("DUPLICATE_LINK", target, "listed more than once");
    listed.add(target);
    if (
      requested.get(target)?.placement !== undefined &&
      saysNothing(link.anchor_text, args.site.get(target))
    )
      add("GENERIC_ANCHOR", target, `anchor ${JSON.stringify(link.anchor_text)} says nothing`);
  }

  const inCopy = new Set<string>();
  const taken = new Map<string, AnchorSpan[]>();
  for (const link of route.contextual_links ?? []) {
    const target = link.target_route_id;
    const place =
      `sections.${link.section_id}.blocks[${link.block_index}]` +
      (link.item_index === undefined ? "" : `.items[${link.item_index}]`);
    if (target === route.route_id) add("SELF_LINK", target, `${place} links to its own page`);
    else if (!args.site.has(target)) add("UNKNOWN_TARGET", target, `${place}: no such route`);
    else if (requested.get(target)?.placement !== "contextual")
      add("UNREQUESTED_LINK", target, `${place}: the contract asks for no link in the copy`);
    if (inCopy.has(target)) add("DUPLICATE_LINK", target, `${place}: linked in the copy twice`);
    inCopy.add(target);
    if (isGenericAnchorText(link.anchor_text))
      add("GENERIC_ANCHOR", target, `${place}: anchor ${JSON.stringify(link.anchor_text)}`);
    if (link.anchor_text.trim().split(/\s+/).length > AUTHORED_ANCHOR_TEXT_MAX_WORDS)
      add(
        "ANCHOR_TOO_LONG",
        target,
        `${place}: anchor has more than ${AUTHORED_ANCHOR_TEXT_MAX_WORDS} words`,
      );
    const text = contextualLinkText(route, link);
    const spans = text === undefined ? [] : anchorSpans(text, link.anchor_text);
    const span = spans[0];
    if (span === undefined) {
      add(
        "ANCHOR_NOT_IN_PLACE",
        target,
        `${place} does not say ${JSON.stringify(link.anchor_text)}`,
      );
      continue;
    }
    if (spans.length > 1) {
      add(
        "ANCHOR_AMBIGUOUS",
        target,
        `${place} says ${JSON.stringify(link.anchor_text)} ${spans.length} times`,
      );
      continue;
    }
    const others = taken.get(place) ?? [];
    if (others.some((other) => span.start < other.end && other.start < span.end))
      add("ANCHOR_OVERLAP", target, `${place}: two links share the same words`);
    taken.set(place, [...others, span]);
  }

  for (const requirement of requirements) {
    const target = requirement.target_route_id;
    if (requirement.placement === "contextual") {
      if (!inCopy.has(target))
        add("MISSING_CONTEXTUAL_LINK", target, "no link to it in the body copy");
    } else if (!listed.has(target) && !inCopy.has(target)) {
      add("MISSING_REQUIRED_LINK", target, "the contract requires this link");
    }
  }
  return faults;
}

/* ------------------------------------------------------------------ */
/* Link graph                                                         */
/* ------------------------------------------------------------------ */

/**
 * Where a link was found. Header, footer and breadcrumb links are `navigation`:
 * they are on every page, so they say nothing about how pages relate.
 */
export type LinkRegion = "navigation" | LinkPlacement;

export interface LinkGraphNode {
  route_id: string;
  path: string;
  /** Absent means the page may be indexed. */
  indexable?: boolean;
}

export interface LinkGraphEdge {
  from: string;
  to: string;
  region: LinkRegion;
}

export interface LinkGraphPage {
  route_id: string;
  path: string;
  indexable: boolean;
  /** Distinct other pages linking here, by region. */
  inbound: Record<LinkRegion, number>;
  /** Distinct pages this one links to from its content (related or contextual). */
  outbound_content: number;
  /** Clicks from the home page through content links. `null` when none lead here. */
  content_depth: number | null;
}

export interface LinkGraphReport {
  pages: LinkGraphPage[];
  /** Indexable pages, other than home, that no other page links to from its content. */
  orphans: string[];
  /** Indexable pages, other than home, that content links from home never reach. */
  unreachable: string[];
  self_links: Array<{ route_id: string; region: LinkRegion }>;
  /** The same target linked more than once from one page's content. */
  duplicate_links: Array<{ from: string; to: string; count: number }>;
  unknown_targets: Array<{ from: string; to: string; region: LinkRegion }>;
}

/**
 * Describe a site's link graph. Output order follows `nodes`, so two equal
 * graphs give equal reports. The home page is the node whose path is `/`.
 */
export function analyzeLinkGraph(
  nodes: readonly LinkGraphNode[],
  edges: readonly LinkGraphEdge[],
): LinkGraphReport {
  const known = new Set(nodes.map((node) => node.route_id));
  const inbound = new Map<string, Record<LinkRegion, Set<string>>>();
  const outbound = new Map<string, Map<string, number>>();
  for (const node of nodes) {
    inbound.set(node.route_id, {
      navigation: new Set(),
      related: new Set(),
      contextual: new Set(),
    });
    outbound.set(node.route_id, new Map());
  }
  const self_links: LinkGraphReport["self_links"] = [];
  const unknown_targets: LinkGraphReport["unknown_targets"] = [];
  for (const edge of edges) {
    if (!known.has(edge.from) || !known.has(edge.to)) {
      unknown_targets.push({ from: edge.from, to: edge.to, region: edge.region });
      continue;
    }
    if (edge.from === edge.to) {
      // A header always links to the page it is on; only a content link to itself is a fault.
      if (edge.region !== "navigation")
        self_links.push({ route_id: edge.from, region: edge.region });
      continue;
    }
    inbound.get(edge.to)?.[edge.region].add(edge.from);
    if (edge.region === "navigation") continue;
    const targets = outbound.get(edge.from);
    targets?.set(edge.to, (targets.get(edge.to) ?? 0) + 1);
  }

  const depth = new Map<string, number>();
  const home = nodes.find((node) => node.path === "/");
  let frontier = home ? [home.route_id] : [];
  for (const id of frontier) depth.set(id, 0);
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const target of outbound.get(id)?.keys() ?? []) {
        if (depth.has(target)) continue;
        depth.set(target, (depth.get(id) ?? 0) + 1);
        next.push(target);
      }
    }
    frontier = next;
  }

  const pages = nodes.map((node): LinkGraphPage => {
    const from = inbound.get(node.route_id);
    return {
      route_id: node.route_id,
      path: node.path,
      indexable: node.indexable !== false,
      inbound: {
        navigation: from?.navigation.size ?? 0,
        related: from?.related.size ?? 0,
        contextual: from?.contextual.size ?? 0,
      },
      outbound_content: outbound.get(node.route_id)?.size ?? 0,
      content_depth: depth.get(node.route_id) ?? null,
    };
  });
  // The only page of a site has no other page to be linked from.
  const judged =
    pages.length < 2 ? [] : pages.filter((page) => page.indexable && page.path !== "/");
  return {
    pages,
    orphans: judged
      .filter((page) => page.inbound.related + page.inbound.contextual === 0)
      .map((page) => page.route_id),
    unreachable: home
      ? judged.filter((page) => page.content_depth === null).map((page) => page.route_id)
      : [],
    self_links,
    duplicate_links: nodes.flatMap((node) =>
      [...(outbound.get(node.route_id) ?? [])]
        .filter(([, count]) => count > 1)
        .map(([to, count]) => ({ from: node.route_id, to, count })),
    ),
    unknown_targets,
  };
}
