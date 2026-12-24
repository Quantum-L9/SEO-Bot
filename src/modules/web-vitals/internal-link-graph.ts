/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * The internal link graph of the live site, read from the pages the
 * discoverability verifier has already fetched (ADR-0024).
 *
 * The build plans a graph; this is the one visitors and crawlers get. It is
 * judged by the same functions the plan uses (`analyzeLinkGraph`), so "no page
 * links here" means the same before and after a release.
 *
 * This is an observation, not a contract check: it never adds a finding, and a
 * site with a poor graph still passes discoverability. What should change is
 * written as `repairs`, one per page to edit, for the intelligence plane to
 * propose.
 */

import { analyzeLinkGraph, type LinkGraphPage, type LinkRegion } from "@quantum-l9/bot-interop";
import { informationCoverage, queryTerms } from "../../build-intelligence/content-duplication.js";
import { clickLimit } from "../../build-intelligence/internal-link-plan.js";
import {
  attr,
  byTag,
  isElement,
  type MarkupDocument,
  type MarkupElement,
  type MarkupNode,
  text,
} from "./markup.js";

/** Links one repair asks a page to gain, so that a proposal stays a small edit. */
export const MAX_NEW_LINKS_PER_PAGE = 2;

export interface PageAnchor {
  href: string;
  text: string;
  region: LinkRegion;
}

/** Elements whose text a reader takes in as running copy. */
const COPY_TAGS = new Set(["p", "li", "dd", "td", "blockquote", "figcaption"]);
const LANDMARK_TAGS = new Set(["nav", "header", "footer"]);

const squash = (value: string) => value.replace(/\s+/g, " ").trim();

/** What the elements around a node make of it. */
interface Surroundings {
  inMain: boolean;
  inLandmark: boolean;
  nav: "related" | "breadcrumb" | null;
  /** The nearest running copy, and whether it says anything outside its links. */
  copy: { prose: boolean } | null;
  inLink: boolean;
}

const OUTSIDE: Surroundings = {
  inMain: false,
  inLandmark: false,
  nav: null,
  copy: null,
  inLink: false,
};

function inside(el: MarkupElement, around: Surroundings): Surroundings {
  if (el.name === "main") return { ...OUTSIDE, inMain: true };
  if (el.name === "a") return { ...around, inLink: true };
  if (COPY_TAGS.has(el.name)) return { ...around, copy: { prose: false } };
  if (!LANDMARK_TAGS.has(el.name)) return around;
  if (el.name !== "nav") return { ...around, inLandmark: true };
  const nav = /breadcrumb/i.test(attr(el, "aria-label") ?? "") ? "breadcrumb" : "related";
  return { ...around, inLandmark: true, nav };
}

/**
 * Where a link sits. Navigation is anything outside `<main>`, and breadcrumbs
 * inside it. A `<nav>` inside main is a list of related pages. A link inside
 * running copy that says more than its links is contextual; a button or a card
 * is not. On a page with no `<main>`, navigation is what the landmarks hold.
 */
function regionOf(around: Surroundings, hasMain: boolean): LinkRegion {
  if (hasMain ? !around.inMain : around.inLandmark) return "navigation";
  if (around.nav) return around.nav === "breadcrumb" ? "navigation" : "related";
  return around.copy?.prose ? "contextual" : "related";
}

/**
 * Every link a crawler may follow, with its words and its place, in document
 * order. One pass over the tree without recursion: how deep the page nests is
 * the sender's choice (`markup.ts`).
 */
export function readPageAnchors(doc: MarkupDocument): PageAnchor[] {
  const hasMain = byTag(doc, "main").length > 0;
  const found: Array<{ href: string; text: string; around: Surroundings }> = [];
  const open: Array<{ node: MarkupNode; around: Surroundings }> = [];
  const enter = (nodes: readonly MarkupNode[], around: Surroundings) => {
    for (let index = nodes.length - 1; index >= 0; index -= 1)
      open.push({ node: nodes[index] as MarkupNode, around });
  };
  enter(doc.children, OUTSIDE);
  for (let entry = open.pop(); entry; entry = open.pop()) {
    const { node, around } = entry;
    if (!isElement(node)) {
      if (node.type === "text" && around.copy && !around.inLink && text(node).trim() !== "")
        around.copy.prose = true;
      continue;
    }
    if (node.name === "a") {
      const href = attr(node, "href")?.trim();
      const rel = (attr(node, "rel") ?? "").toLowerCase().split(/\s+/);
      // A fragment stays on the page, so it is not a link between pages.
      if (href && !href.startsWith("#") && !rel.includes("nofollow"))
        found.push({ href, text: squash(text(node)), around });
    }
    enter(node.children, inside(node, around));
  }
  // The copy around a link is only known to say more once all of it was read.
  return found.map(({ around, ...link }) => ({ ...link, region: regionOf(around, hasMain) }));
}

// ─── The graph ───────────────────────────────────────────────────────────────

/** One declared public page, as the verifier read it. `anchors` is null when it did not answer 200. */
export interface LivePage {
  path: string;
  indexable: boolean;
  title: string;
  h1: string;
  anchors: PageAnchor[] | null;
}

/** A link on the production origin to a page the site spec does not declare. */
export interface UndeclaredLink {
  from: string;
  href: string;
  url: string;
}

export interface LinkRepair {
  /** The page to edit: the one that carries the link, not the one it leads to. */
  page: string;
  add_links: Array<{ to: string; reason: "no_content_link" | "unreachable" | "too_deep" }>;
  broken_links: Array<{ href: string; status: number }>;
}

export interface LiveLinkGraph {
  /** False when an indexable page could not be read. An incomplete graph proposes nothing. */
  complete: boolean;
  unread_pages: string[];
  pages: LinkGraphPage[];
  orphans: string[];
  unreachable: string[];
  too_deep: string[];
  /** Links that name a declared page by another spelling (a missing slash), so a redirect answers. */
  indirect_links: Array<{ from: string; href: string; to: string }>;
  repairs: LinkRepair[];
  /** Pages that need a link and that no page has room to carry one to. */
  unplaced: string[];
}

interface Edge {
  from: string;
  to: string;
  region: LinkRegion;
}

/** The comparable form of a path: no trailing slash, no index file. */
function pageKey(pathname: string): string {
  const path = pathname.replace(/\/index\.html?$/, "/");
  return path.length > 1 ? path.replace(/\/$/, "") : path;
}

function targetOf(origin: string, from: string, href: string): URL | null {
  try {
    const url = new URL(href, new URL(from, origin));
    return url.origin === origin ? url : null;
  } catch {
    return null;
  }
}

/** Links on the origin that lead to no declared page, once each per page. A file is not a page. */
export function undeclaredLinks(origin: string, pages: readonly LivePage[]): UndeclaredLink[] {
  const declared = new Set(pages.map((page) => pageKey(new URL(page.path, origin).pathname)));
  const found = new Map<string, UndeclaredLink>();
  for (const page of pages) {
    for (const { href } of page.anchors ?? []) {
      const url = targetOf(origin, page.path, href);
      if (!url || declared.has(pageKey(url.pathname))) continue;
      if (/\.(?!html?$)[a-z0-9]{1,8}$/i.test(url.pathname)) continue;
      url.hash = "";
      found.set(`${page.path} ${url.href}`, { from: page.path, href, url: url.href });
    }
  }
  return [...found.values()];
}

/**
 * Which page should carry each missing link: the closest in subject among pages
 * a visitor can already reach, preferring one that was given fewer links. Every
 * link added is counted before the next is placed, so a page two clicks behind
 * an orphan is not given a link it no longer needs.
 */
function planRepairs(
  pages: readonly LivePage[],
  edges: readonly Edge[],
): { additions: Map<string, LinkRepair["add_links"]>; unplaced: string[] } {
  const readable = pages.filter((page) => page.indexable && page.anchors !== null);
  const nodes = readable.map((page) => ({ route_id: page.path, path: page.path }));
  const subject = new Map(
    readable.map((page) => [
      page.path,
      queryTerms(`${page.title} ${page.h1} ${page.path.replace(/[/_-]+/g, " ")}`),
    ]),
  );
  const limit = clickLimit(readable.length);
  const planned: Edge[] = edges.filter((edge) => subject.has(edge.from) && subject.has(edge.to));
  const additions = new Map<string, LinkRepair["add_links"]>();
  const unplaced = new Set<string>();

  for (;;) {
    const graph = analyzeLinkGraph(nodes, planned);
    const depth = new Map(graph.pages.map((page) => [page.path, page.content_depth]));
    const deep = graph.pages.filter((page) => (page.content_depth ?? 0) > limit);
    const need = [
      ...graph.orphans.map((to) => ({ to, reason: "no_content_link" as const })),
      ...graph.unreachable.map((to) => ({ to, reason: "unreachable" as const })),
      ...deep.map((page) => ({ to: page.path, reason: "too_deep" as const })),
    ].find((entry) => !unplaced.has(entry.to));
    if (!need) return { additions, unplaced: [...unplaced] };

    const wanted = subject.get(need.to) ?? new Set<string>();
    const [source] = readable
      .filter((page) => {
        const at = depth.get(page.path);
        return (
          page.path !== need.to &&
          at !== null &&
          at !== undefined &&
          at < limit &&
          (additions.get(page.path)?.length ?? 0) < MAX_NEW_LINKS_PER_PAGE &&
          !planned.some(
            (edge) =>
              edge.from === page.path && edge.to === need.to && edge.region !== "navigation",
          )
        );
      })
      .map((page, index) => ({
        path: page.path,
        index,
        close: informationCoverage(wanted, subject.get(page.path) ?? new Set()),
        given: additions.get(page.path)?.length ?? 0,
      }))
      .sort((a, b) => b.close - a.close || a.given - b.given || a.index - b.index);
    if (!source) {
      unplaced.add(need.to);
      continue;
    }
    additions.set(source.path, [...(additions.get(source.path) ?? []), need]);
    planned.push({ from: source.path, to: need.to, region: "contextual" });
  }
}

/**
 * The graph of one verified site. `broken` maps a URL to its status for the
 * undeclared links that answered 404 or 410; any other answer proves nothing.
 */
export function buildLiveLinkGraph(
  origin: string,
  pages: readonly LivePage[],
  broken: ReadonlyMap<string, number> = new Map(),
): LiveLinkGraph {
  const byKey = new Map(
    pages.map((page) => [pageKey(new URL(page.path, origin).pathname), page.path]),
  );
  const edges: Edge[] = [];
  const indirect = new Map<string, LiveLinkGraph["indirect_links"][number]>();
  for (const page of pages) {
    for (const anchor of page.anchors ?? []) {
      const url = targetOf(origin, page.path, anchor.href);
      const to = url && byKey.get(pageKey(url.pathname));
      if (!url || !to) continue;
      // A link into a section of the same page is not a link between pages.
      if (to === page.path && url.hash) continue;
      edges.push({ from: page.path, to, region: anchor.region });
      if (url.pathname !== new URL(to, origin).pathname)
        indirect.set(`${page.path} ${to}`, { from: page.path, href: anchor.href, to });
    }
  }

  const nodes = pages.map((page) => ({
    route_id: page.path,
    path: page.path,
    indexable: page.indexable,
  }));
  const graph = analyzeLinkGraph(nodes, edges);
  const limit = clickLimit(pages.filter((page) => page.indexable).length);
  const unread = pages.filter((page) => page.indexable && page.anchors === null);
  const complete = unread.length === 0;
  const { additions, unplaced } = complete
    ? planRepairs(pages, edges)
    : { additions: new Map<string, LinkRepair["add_links"]>(), unplaced: [] };

  const brokenOn = new Map<string, LinkRepair["broken_links"]>();
  for (const link of undeclaredLinks(origin, pages)) {
    const status = broken.get(link.url);
    if (status === undefined) continue;
    brokenOn.set(link.from, [...(brokenOn.get(link.from) ?? []), { href: link.href, status }]);
  }
  return {
    complete,
    unread_pages: unread.map((page) => page.path),
    pages: graph.pages,
    orphans: graph.orphans,
    unreachable: graph.unreachable,
    too_deep: graph.pages
      .filter((page) => page.indexable && (page.content_depth ?? 0) > limit)
      .map((page) => page.path),
    indirect_links: [...indirect.values()],
    repairs: pages
      .map((page) => ({
        page: page.path,
        add_links: additions.get(page.path) ?? [],
        broken_links: brokenOn.get(page.path) ?? [],
      }))
      .filter((repair) => repair.add_links.length + repair.broken_links.length > 0),
    unplaced,
  };
}

// ─── Between two runs ────────────────────────────────────────────────────────

export interface LinkGraphChange {
  /** Faults the earlier run had and this one does not. */
  closed: string[];
  /** Faults this run has and the earlier one did not. */
  opened: string[];
}

function faultsOf(graph: LiveLinkGraph): string[] {
  return [
    ...graph.orphans.map((page) => `no_content_link ${page}`),
    // A page nothing links to is also unreachable. That is one fault, not two.
    ...graph.unreachable
      .filter((page) => !graph.orphans.includes(page))
      .map((page) => `unreachable ${page}`),
    ...graph.too_deep.map((page) => `too_deep ${page}`),
    ...graph.repairs.flatMap((repair) =>
      repair.broken_links.map((link) => `broken_link ${repair.page} ${link.href}`),
    ),
  ];
}

/**
 * What a release did to the links, by observation. Null when either run could
 * not read every page: a page that did not answer has not been repaired.
 */
export function compareLinkGraphs(
  before: LiveLinkGraph | null,
  after: LiveLinkGraph,
): LinkGraphChange | null {
  if (!before?.complete || !after.complete) return null;
  const had = new Set(faultsOf(before));
  const has = new Set(faultsOf(after));
  return {
    closed: [...had].filter((fault) => !has.has(fault)),
    opened: [...has].filter((fault) => !had.has(fault)),
  };
}
