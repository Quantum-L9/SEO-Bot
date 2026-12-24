/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * The site's internal-link plan (deterministic, no model call).
 *
 * The blueprint model proposes links page by page, four pages at a time, so no
 * call ever sees the whole graph: a page can end up with no link pointing at
 * it, or four links can point at the same one. This step runs once, on the
 * merged routes, and decides the graph:
 *
 *  - the model's proposals are kept as the editorial judgement. Only a self
 *    link, a repeat, a target that is not indexable, or a proposal beyond the
 *    page's limit is removed;
 *  - every indexable page but home gets a link from another page's content, and
 *    commercial and transactional pages get two where the site is big enough;
 *  - every indexable page can be reached from home through content links within
 *    the site's click limit (`clickLimit`: three up to 42 pages, then more);
 *  - an added link comes from the page whose subject is closest to the target,
 *    measured with the same terms the duplication gate uses.
 *
 * Gaps are read from the finished graph, so what could not be satisfied, or was
 * undone by a later step, is reported and never hidden.
 */

import {
  analyzeLinkGraph,
  type LinkGraphReport,
  type LinkPlacement,
  type SEOContentBlueprintRequestRoute,
  type SEOContentBlueprintRoute,
} from "@quantum-l9/bot-interop";
import { informationCoverage, queryTerms } from "./content-duplication.js";

/** Content links one page carries. More than this and none of them stands out. */
export const MAX_LINKS_PER_PAGE = 4;
/** Of those, how many sit inside the body copy. */
export const MAX_CONTEXTUAL_LINKS_PER_PAGE = 2;
/** Clicks from home, through content links, within which every page of a normal site is reachable. */
export const MAX_CONTENT_DEPTH = 3;
/** A commercial or transactional page wants this many linking pages, site size permitting. */
const PRIORITY_INBOUND = 2;
/** Below this many indexable pages, one linking page is enough for every page. */
const PRIORITY_INBOUND_MIN_PAGES = 4;

/**
 * The click limit for a site of this many pages. MAX_LINKS_PER_PAGE links reach
 * at most 1 + 4 + 16 + 64 = 85 pages in three clicks, and only if no page is
 * linked twice. The limit is the smallest one whose tree could hold twice the
 * site, which leaves room for links chosen by subject.
 */
export function clickLimit(pageCount: number): number {
  let limit = 1;
  let reachable = 1 + MAX_LINKS_PER_PAGE;
  while (limit < MAX_CONTENT_DEPTH || reachable < 2 * pageCount) {
    limit += 1;
    reachable += MAX_LINKS_PER_PAGE ** limit;
  }
  return limit;
}

type Link = SEOContentBlueprintRoute["internal_links"][number];

export interface InternalLinkChange {
  from: string;
  to: string;
  reason: string;
}

/** What the plan changed, for the blueprint evidence. */
export interface InternalLinkPlanEvidence {
  before: LinkGraphReport;
  after: LinkGraphReport;
  /** Links in the plan that the model did not propose. */
  added: InternalLinkChange[];
  /** Proposals that are not in the plan. A repeat of a kept one is in `before.duplicate_links`. */
  removed: InternalLinkChange[];
  /** Pages the plan could not serve, each with the reason. */
  gaps: Array<{ route_id: string; reason: string }>;
}

interface PlannedPage {
  route: SEOContentBlueprintRoute;
  index: number;
  indexable: boolean;
  placements: readonly LinkPlacement[] | undefined;
  subject: ReadonlySet<string>;
  breadth: ReadonlySet<string>;
  /** Targets the model chose, which an addition may displace only as a last resort. */
  links: Link[];
}

const isPriority = (page: PlannedPage): boolean =>
  page.route.search_intent.journey_stage !== "informational";

function termsOf(values: readonly string[]): Set<string> {
  return new Set(values.flatMap((value) => [...queryTerms(value)]));
}

/** How well a link from `source` fits a reader looking for `target`: 0 to 2. */
function relevance(source: PlannedPage, target: PlannedPage): number {
  return (
    informationCoverage(target.subject, source.breadth) +
    informationCoverage(source.subject, target.breadth)
  );
}

const JOURNEY = { informational: 0, commercial: 1, transactional: 2 } as const;

/** Whether the link moves a reader forward, to the same or the next stage. */
function movesForward(source: PlannedPage, target: PlannedPage): boolean {
  const step =
    JOURNEY[target.route.search_intent.journey_stage] -
    JOURNEY[source.route.search_intent.journey_stage];
  return step === 0 || step === 1;
}

function graphOf(pages: readonly PlannedPage[], linksOf: (page: PlannedPage) => readonly Link[]) {
  return analyzeLinkGraph(
    pages.map((page) => ({
      route_id: page.route.route_id,
      path: page.route.path,
      indexable: page.indexable,
    })),
    pages.flatMap((page) =>
      linksOf(page).map((link) => ({
        from: page.route.route_id,
        to: link.target_route_id,
        region: link.placement ?? ("related" as const),
      })),
    ),
  );
}

/**
 * Plan the whole site's links. Pure: the same routes give the same plan, and
 * the input is not modified.
 */
export function planInternalLinks(
  routes: readonly SEOContentBlueprintRoute[],
  requested: readonly SEOContentBlueprintRequestRoute[],
): { routes: SEOContentBlueprintRoute[]; evidence: InternalLinkPlanEvidence } {
  const requestById = new Map(requested.map((route) => [route.route_id, route]));
  /** Why each link was added or a proposal dropped, last reason first. Read against the final plan. */
  const reasons: InternalLinkChange[] = [];

  const pages = routes.map((route, index): PlannedPage => {
    const request = requestById.get(route.route_id);
    return {
      route,
      index,
      indexable: request?.indexable !== false,
      placements: request?.link_placements,
      subject: termsOf([route.targets.primary_query]),
      breadth: termsOf([
        route.targets.primary_query,
        ...route.targets.supporting_queries,
        ...route.targets.topics,
        ...route.targets.entities,
        ...(request?.keywords ?? []),
      ]),
      links: [],
    };
  });
  const byId = new Map(pages.map((page) => [page.route.route_id, page]));
  const before = graphOf(pages, (page) => page.route.internal_links);

  for (const page of pages) keepProposals(page, byId, reasons);

  const indexable = pages.filter((page) => page.indexable);
  // Every visit can start at home, so its links count even on a site that hides it from search.
  const sources = pages.filter((page) => page.indexable || page.route.path === "/");
  const limit = clickLimit(indexable.length);
  const inbound = (target: PlannedPage): number =>
    sources.filter((page) => linksTo(page, target)).length;
  const wanted = (page: PlannedPage): number => {
    if (page.route.path === "/") return 0;
    const target =
      isPriority(page) && indexable.length >= PRIORITY_INBOUND_MIN_PAGES ? PRIORITY_INBOUND : 1;
    return Math.min(target, sources.filter((source) => source !== page).length);
  };

  const add = (source: PlannedPage, target: PlannedPage, reason: string): void => {
    source.links.push(linkTo(source, target));
    reasons.unshift({ from: source.route.route_id, to: target.route.route_id, reason });
  };

  /**
   * The best page among `candidates` to link to `target`, with room made if
   * needed. Room is made only by dropping a link whose target keeps the
   * linking pages it wants without it, and never one that a page needs to stay
   * reachable or within the click limit.
   */
  const linkFrom = (
    candidates: readonly PlannedPage[],
    target: PlannedPage,
    reason: string,
  ): boolean => {
    const usable = candidates
      .filter((page) => page !== target && !linksTo(page, target))
      .sort(
        (left, right) =>
          relevance(right, target) - relevance(left, target) ||
          Number(movesForward(right, target)) - Number(movesForward(left, target)) ||
          left.links.length - right.links.length ||
          left.index - right.index,
      );
    const open = usable.find((page) => page.links.length < MAX_LINKS_PER_PAGE);
    if (open) {
      add(open, target, reason);
      return true;
    }
    const depths = contentDepths(pages);
    for (const page of usable) {
      const spare = [...page.links]
        .reverse()
        .map((link) => ({ link, page: byId.get(link.target_route_id) }))
        .filter((entry) => entry.page !== undefined && inbound(entry.page) > wanted(entry.page))
        .sort((a, b) => relevance(page, a.page!) - relevance(page, b.page!))
        .find((entry) => !strands(pages, page, entry.link, target, depths, limit));
      if (!spare) continue;
      const from = page.route.route_id;
      const to = spare.link.target_route_id;
      page.links = page.links.filter((link) => link !== spare.link);
      reasons.unshift({ from, to, reason: `made room for a link to ${target.route.route_id}` });
      add(page, target, reason);
      return true;
    }
    return false;
  };

  // Pages that sell or convert first, so they get the closest linking pages.
  const order = [...indexable].sort(
    (left, right) =>
      JOURNEY[right.route.search_intent.journey_stage] -
        JOURNEY[left.route.search_intent.journey_stage] || left.index - right.index,
  );
  // Every page once before any page twice.
  for (let round = 1; round <= PRIORITY_INBOUND; round += 1) {
    for (const target of order) {
      if (wanted(target) < round || inbound(target) >= round) continue;
      linkFrom(
        sources,
        target,
        round === 1 ? "no other page linked to it" : "a page that sells or converts wants two",
      );
    }
  }

  // Within reach of home. A page once within the limit stays there (`strands`),
  // so every added link leaves fewer pages outside it. No pass can be needed more
  // often than there are pages, and none is run.
  const hasHome = pages.some((page) => page.route.path === "/");
  const near = (page: PlannedPage, depths: ReadonlyMap<string, number>, within: number): boolean =>
    (depths.get(page.route.route_id) ?? Number.POSITIVE_INFINITY) <= within;
  for (let pass = 0, progress = hasHome; progress && pass < order.length; pass += 1) {
    progress = false;
    for (const target of order) {
      const depths = contentDepths(pages);
      if (near(target, depths, limit)) continue;
      const linked = linkFrom(
        sources.filter((page) => near(page, depths, limit - 1)),
        target,
        `not reachable from home within ${limit} clicks`,
      );
      progress ||= linked;
    }
  }

  const depths = contentDepths(pages);
  const gaps: InternalLinkPlanEvidence["gaps"] = [];
  if (!hasHome && pages.length > 1)
    gaps.push({
      route_id: "/",
      reason: "the site has no home page, so click depth is not planned",
    });
  for (const page of order) {
    const { route_id } = page.route;
    const links = inbound(page);
    if (links < wanted(page))
      gaps.push({
        route_id,
        reason: `${links} page(s) link to it and it wants ${wanted(page)}; no page has room`,
      });
    if (hasHome && !near(page, depths, limit))
      gaps.push({
        route_id,
        reason:
          `${depths.has(route_id) ? `${depths.get(route_id)} clicks from home` : "not reachable from home"}` +
          `; the limit is ${limit}, and no page near home has room for a link to it`,
      });
  }

  for (const page of pages) place(page, byId);
  const after = graphOf(pages, (page) => page.links);
  const { added, removed } = changesOf(pages, reasons);
  return {
    routes: pages.map((page) => ({ ...page.route, internal_links: page.links })),
    evidence: { before, after, added, removed, gaps },
  };
}

/** The difference between the proposals and the finished plan, each change with its last reason. */
function changesOf(
  pages: readonly PlannedPage[],
  reasons: readonly InternalLinkChange[],
): Pick<InternalLinkPlanEvidence, "added" | "removed"> {
  const change = (from: string, to: string): InternalLinkChange => ({
    from,
    to,
    reason:
      reasons.find((entry) => entry.from === from && entry.to === to)?.reason ?? "not recorded",
  });
  const targets = (links: readonly Link[]) => new Set(links.map((link) => link.target_route_id));
  return {
    added: pages.flatMap((page) => {
      const proposed = targets(page.route.internal_links);
      return [...targets(page.links)]
        .filter((to) => !proposed.has(to))
        .map((to) => change(page.route.route_id, to));
    }),
    removed: pages.flatMap((page) => {
      const planned = targets(page.links);
      return [...targets(page.route.internal_links)]
        .filter((to) => !planned.has(to))
        .map((to) => change(page.route.route_id, to));
    }),
  };
}

function linksTo(page: PlannedPage, target: PlannedPage): boolean {
  return page.links.some((link) => link.target_route_id === target.route.route_id);
}

/** Take the model's proposals in its own order, minus what no page should carry. */
function keepProposals(
  page: PlannedPage,
  byId: ReadonlyMap<string, PlannedPage>,
  reasons: InternalLinkChange[],
): void {
  const from = page.route.route_id;
  for (const link of page.route.internal_links) {
    const to = link.target_route_id;
    const target = byId.get(to);
    const drop = (reason: string) => reasons.unshift({ from, to, reason });
    if (target === undefined) drop("no such route");
    else if (target === page) drop("a page does not link to itself");
    else if (linksTo(page, target)) continue;
    else if (!target.indexable) drop("the target is kept out of search");
    else if (page.links.length >= MAX_LINKS_PER_PAGE)
      drop(`more than ${MAX_LINKS_PER_PAGE} links on one page`);
    else page.links.push({ target_route_id: to, purpose: link.purpose });
  }
}

/** Clicks from home through content links, for every page that can be reached. */
function contentDepths(pages: readonly PlannedPage[]): Map<string, number> {
  return new Map(
    graphOf(pages, (page) => page.links)
      .pages.filter((page) => page.content_depth !== null)
      .map((page) => [page.route_id, page.content_depth ?? 0]),
  );
}

/** A link to `target`, in the model's own words for it when it proposed one. */
function linkTo(source: PlannedPage, target: PlannedPage): Link {
  const { route_id } = target.route;
  const proposed = source.route.internal_links.find((link) => link.target_route_id === route_id);
  return {
    target_route_id: route_id,
    purpose:
      proposed?.purpose ?? `Next step for this reader: ${target.route.targets.primary_query}`,
  };
}

/**
 * Whether swapping one link for a link to `target` takes a page's path from
 * home away, or puts a page that is within the click limit outside it.
 */
function strands(
  pages: readonly PlannedPage[],
  from: PlannedPage,
  dropped: Link,
  target: PlannedPage,
  depths: ReadonlyMap<string, number>,
  limit: number,
): boolean {
  const after = graphOf(pages, (page) =>
    page === from
      ? [...page.links.filter((link) => link !== dropped), linkTo(from, target)]
      : page.links,
  );
  return after.pages.some((page) => {
    const before = depths.get(page.route_id);
    if (before === undefined || !page.indexable) return false;
    return page.content_depth === null || (before <= limit && page.content_depth > limit);
  });
}

/**
 * Give each link its place. Links in the copy go to the closest subjects; the
 * rest go to the page's list of links. A requester that did not say where a
 * page can present links gets no `placement`, and its contract is unchanged.
 */
function place(page: PlannedPage, byId: ReadonlyMap<string, PlannedPage>): void {
  const { placements } = page;
  if (placements === undefined) return;
  const inCopy = new Set<string>();
  if (placements.includes("contextual")) {
    const ranked = page.links
      .map((link, index) => ({ link, index, target: byId.get(link.target_route_id) }))
      // The home page has no subject a sentence could name.
      .filter((entry) => entry.target !== undefined && entry.target.route.path !== "/")
      .sort(
        (left, right) =>
          relevance(page, right.target!) - relevance(page, left.target!) ||
          Number(isPriority(right.target!)) - Number(isPriority(left.target!)) ||
          left.index - right.index,
      );
    for (const { link } of ranked.slice(0, MAX_CONTEXTUAL_LINKS_PER_PAGE))
      inCopy.add(link.target_route_id);
  }
  page.links = page.links.map((link) => ({
    ...link,
    placement: inCopy.has(link.target_route_id) ? "contextual" : "related",
  }));
}
