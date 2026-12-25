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
 * written as `repairs`, by page to edit, for the intelligence plane to propose.
 * A path is all that is kept of a link: no words, query or fragment.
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

/** Links one check asks a page to gain. */
export const MAX_NEW_LINKS_PER_PAGE = 2;
/** Links one check asks a site to gain. The next check, after a release, asks for the rest. */
export const MAX_NEW_LINKS = 50;
/** Undeclared link targets requested per run, to see whether they are dead. */
export const MAX_LINK_PROBES = 20;

export interface PageAnchor {
  href: string;
  region: LinkRegion;
}

/** Elements whose text a reader takes in as running copy. */
const COPY_TAGS = new Set(["p", "li", "dd", "td", "blockquote", "figcaption"]);
const LANDMARK_TAGS = new Set(["nav", "header", "footer"]);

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
 * Every link a crawler may follow, with its place on the page, in document
 * order. One pass over the tree without recursion: how deep the page nests is
 * the sender's choice (`markup.ts`).
 */
export function readPageAnchors(doc: MarkupDocument): PageAnchor[] {
  const hasMain = byTag(doc, "main").length > 0;
  const found: Array<{ href: string; around: Surroundings }> = [];
  const open: Array<{ node: MarkupNode; around: Surroundings }> = [];
  const enter = (nodes: readonly MarkupNode[], around: Surroundings) => {
    for (let index = nodes.length - 1; index >= 0; index -= 1)
      open.push({ node: nodes[index] as MarkupNode, around });
  };
  enter(doc.children, OUTSIDE);
  for (let entry = open.pop(); entry; entry = open.pop()) {
    const { node, around } = entry;
    if (!isElement(node)) {
      if (node.type === "text" && around.copy && !around.inLink && /[\p{L}\p{N}]/u.test(text(node)))
        around.copy.prose = true;
      continue;
    }
    if (node.name === "a") {
      const href = attr(node, "href")?.trim();
      const rel = (attr(node, "rel") ?? "").toLowerCase().split(/\s+/);
      // A fragment stays on the page, so it is not a link between pages.
      if (href && !href.startsWith("#") && !rel.includes("nofollow")) found.push({ href, around });
    }
    enter(node.children, inside(node, around));
  }
  // The copy around a link is only known to say more once all of it was read.
  return found.map(({ around, ...link }) => ({ ...link, region: regionOf(around, hasMain) }));
}

// ─── The graph ───────────────────────────────────────────────────────────────

/** One declared public page, as the verifier read it. */
export interface LivePage {
  path: string;
  indexable: boolean;
  title: string;
  h1: string;
  /** What the page's `<base href>` says its links start from. */
  base?: string | null;
  /** Null when the page was not read: no 200, a body that was cut off, or next to no text. */
  anchors: PageAnchor[] | null;
}

export interface LiveSite {
  origin: string;
  /** Host names that serve this site: the production host and its declared aliases. */
  hosts: ReadonlySet<string>;
  pages: readonly LivePage[];
  /** Declared pages an anonymous visitor may not read. A link to one is neither dead nor an edge. */
  protectedPaths: readonly string[];
}

/** A path on the site that no declared page answers for, and the pages that link to it. */
export interface UndeclaredTarget {
  path: string;
  /** Pages whose own content links there. Each needs its own edit. */
  content: string[];
  /** Pages that carry the link in a header, footer or menu. One edit serves them all. */
  navigation: string[];
}

export type MissingLink = "no_content_link" | "unreachable" | "too_deep";

/** One change to one page. */
export type LinkEdit =
  | { fault: MissingLink; to: string }
  /** `shared_by`: how many pages carry the link in a shared part; 0 for a link in the copy. */
  | { fault: "dead_link"; to: string; status: number; shared_by: number };

export interface LinkRepair {
  /** The page to edit: the one that carries the link, not the one it leads to. */
  page: string;
  edits: LinkEdit[];
}

export interface LiveLinkGraph {
  /** False when a page could not be read. An incomplete graph proposes nothing. */
  complete: boolean;
  unread_pages: string[];
  pages: LinkGraphPage[];
  orphans: string[];
  unreachable: string[];
  too_deep: string[];
  /** Links that name a declared page by another spelling (a missing slash, another host or scheme). */
  indirect_links: Array<{ from: string; to: string }>;
  /** Paths outside the declared pages of which this run cannot say whether they answer. */
  unchecked_links: string[];
  repairs: LinkRepair[];
  /** Pages that need a link and that no page has room to carry one to. */
  unplaced: string[];
}

/** What a request for an undeclared path showed: its status when dead, "alive", or nothing. */
export type ProbeResult = 404 | 410 | "alive";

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

const keyOf = (origin: string, path: string) => pageKey(new URL(path, origin).pathname);

/** Where each of the site's links leads, for links that stay on the site. */
function* linksWithin(
  site: LiveSite,
): Generator<{ page: LivePage; url: URL; region: LinkRegion; direct: boolean }> {
  for (const page of site.pages) {
    const at = new URL(page.path, site.origin);
    const start = page.base && URL.canParse(page.base, at.href) ? new URL(page.base, at) : at;
    for (const { href, region } of page.anchors ?? []) {
      if (!URL.canParse(href, start.href)) continue;
      const url = new URL(href, start);
      if (!/^https?:$/.test(url.protocol) || !site.hosts.has(url.hostname)) continue;
      yield { page, url, region, direct: url.origin === at.origin };
    }
  }
}

/** Not a page: a file, or a path a proxy answers for. */
const NOT_A_PAGE = /\.(?!(?:html?|php|aspx?|jsp)$)[a-z0-9]{1,8}$|^\/cdn-cgi\//i;

/**
 * Links on the site that lead to no declared page, by target. One with a query
 * is left out: it can stand for an action (a cart, a log-out) and not a page.
 */
export function undeclaredTargets(site: LiveSite): UndeclaredTarget[] {
  const declared = new Set(
    [...site.pages.map((page) => page.path), ...site.protectedPaths].map((path) =>
      keyOf(site.origin, path),
    ),
  );
  const found = new Map<string, { content: Set<string>; navigation: Set<string> }>();
  for (const { page, url, region } of linksWithin(site)) {
    const path = url.pathname;
    if (url.search || declared.has(pageKey(path)) || NOT_A_PAGE.test(path)) continue;
    const from = found.get(path) ?? { content: new Set(), navigation: new Set() };
    from[region === "navigation" ? "navigation" : "content"].add(page.path);
    found.set(path, from);
  }
  return [...found].map(([path, { content, navigation }]) => ({
    path,
    content: [...content],
    navigation: [...navigation],
  }));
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
): { additions: Map<string, LinkEdit[]>; unplaced: string[] } {
  // Menus decide neither an orphan nor a click distance here, and are most of a site's links.
  const planned = edges.filter((edge) => edge.region !== "navigation");
  const nodes = pages.map(({ path, indexable }) => ({ route_id: path, path, indexable }));
  const subject = new Map(
    pages.map((page) => [
      page.path,
      queryTerms(`${page.title} ${page.h1} ${page.path.replace(/[/_-]+/g, " ")}`),
    ]),
  );
  // A page kept out of search passes nothing on, except home: every visit can start there.
  const sources = pages.filter((page) => page.indexable || page.path === "/");
  const limit = clickLimit(pages.filter((page) => page.indexable).length);
  const additions = new Map<string, LinkEdit[]>();
  const unplaced = new Set<string>();

  for (let placed = 0; placed < MAX_NEW_LINKS; ) {
    const graph = analyzeLinkGraph(nodes, planned);
    const depth = new Map(graph.pages.map((page) => [page.path, page.content_depth]));
    const deep = graph.pages.filter((page) => page.indexable && (page.content_depth ?? 0) > limit);
    const needs = [
      ...graph.orphans.map((to) => ({ to, fault: "no_content_link" as const })),
      ...graph.unreachable.map((to) => ({ to, fault: "unreachable" as const })),
      ...deep.map((page) => ({ to: page.path, fault: "too_deep" as const })),
    ].filter((entry) => !unplaced.has(entry.to));
    if (needs.length === 0) break;

    for (const need of needs) {
      const wanted = subject.get(need.to) ?? new Set<string>();
      const [source] = sources
        .filter((page) => {
          const at = depth.get(page.path) ?? Number.POSITIVE_INFINITY;
          return (
            page.path !== need.to &&
            at < limit &&
            (additions.get(page.path)?.length ?? 0) < MAX_NEW_LINKS_PER_PAGE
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
      placed += 1;
      break;
    }
  }
  return { additions, unplaced: [...unplaced] };
}

/** The graph of one verified site. `probes` holds what was learned about undeclared paths. */
export function buildLiveLinkGraph(
  site: LiveSite,
  probes: ReadonlyMap<string, ProbeResult> = new Map(),
): LiveLinkGraph {
  const { origin, pages } = site;
  const byKey = new Map(pages.map((page) => [keyOf(origin, page.path), page.path]));
  const edges = new Map<string, Edge>();
  const indirect = new Map<string, LiveLinkGraph["indirect_links"][number]>();
  for (const { page, url, region, direct } of linksWithin(site)) {
    const to = byKey.get(pageKey(url.pathname));
    if (!to || to === page.path) continue;
    edges.set(`${page.path} ${to} ${region}`, { from: page.path, to, region });
    if (!direct || url.pathname !== new URL(to, origin).pathname)
      indirect.set(`${page.path} ${to}`, { from: page.path, to });
  }

  const nodes = pages.map(({ path, indexable }) => ({ route_id: path, path, indexable }));
  const graph = analyzeLinkGraph(nodes, [...edges.values()]);
  const limit = clickLimit(pages.filter((page) => page.indexable).length);
  const unread = pages.filter((page) => page.anchors === null).map((page) => page.path);
  const complete = unread.length === 0;
  const { additions, unplaced } = complete
    ? planRepairs(pages, [...edges.values()])
    : { additions: new Map<string, LinkEdit[]>(), unplaced: [] };

  const targets = undeclaredTargets(site);
  const dead = new Map<string, LinkEdit[]>();
  for (const { path, content, navigation } of targets) {
    const status = probes.get(path);
    if (status !== 404 && status !== 410) continue;
    const add = (page: string, shared_by: number) =>
      dead.set(page, [
        ...(dead.get(page) ?? []),
        { fault: "dead_link", to: path, status, shared_by },
      ]);
    if (navigation[0] !== undefined) add(navigation[0], navigation.length);
    for (const page of content) add(page, 0);
  }
  return {
    complete,
    unread_pages: unread,
    pages: graph.pages,
    orphans: graph.orphans,
    unreachable: graph.unreachable,
    too_deep: graph.pages
      .filter((page) => page.indexable && (page.content_depth ?? 0) > limit)
      .map((page) => page.path),
    indirect_links: [...indirect.values()],
    unchecked_links: targets.map((target) => target.path).filter((path) => !probes.has(path)),
    repairs: pages
      .map((page) => ({
        page: page.path,
        edits: [...(additions.get(page.path) ?? []), ...(dead.get(page.path) ?? [])],
      }))
      .filter((repair) => repair.edits.length > 0),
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

/** Every fault of a graph by name, with the path it is about. */
function faultsOf(graph: LiveLinkGraph): Map<string, string> {
  const orphans = new Set(graph.orphans);
  const faults = new Map<string, string>();
  for (const page of graph.orphans) faults.set(`no_content_link ${page}`, page);
  // A page nothing links to is also unreachable. That is one fault, not two.
  for (const page of graph.unreachable)
    if (!orphans.has(page)) faults.set(`unreachable ${page}`, page);
  for (const page of graph.too_deep) faults.set(`too_deep ${page}`, page);
  for (const { page, edits } of graph.repairs)
    for (const edit of edits)
      if (edit.fault === "dead_link")
        faults.set(
          edit.shared_by > 0 ? `dead_link ${edit.to}` : `dead_link ${edit.to} on ${page}`,
          edit.to,
        );
  return faults;
}

/**
 * What changed in the links, by observation. Null when either run could not
 * read every page. A dead link this run did not check is neither repaired nor
 * still dead, so it is in neither list.
 */
export function compareLinkGraphs(
  before: LiveLinkGraph | null,
  after: LiveLinkGraph,
): LinkGraphChange | null {
  if (!before?.complete || !after.complete) return null;
  const had = faultsOf(before);
  const has = faultsOf(after);
  const unchecked = new Set(after.unchecked_links);
  return {
    closed: [...had].flatMap(([fault, path]) =>
      has.has(fault) || unchecked.has(path) ? [] : [fault],
    ),
    opened: [...has.keys()].filter((fault) => !had.has(fault)),
  };
}
