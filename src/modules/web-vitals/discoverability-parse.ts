/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Pure parsing helpers for the discoverability verifier: robots.txt (RFC 9309),
 * sitemaps (sitemaps.org protocol) and the HTML signals a crawler reads without
 * running JavaScript. No I/O here.
 */

import { type PageAnchor, readPageAnchors } from "./internal-link-graph.js";
import { attr, byTag, type MarkupElement, parseHtml, parseXml, remove, text } from "./markup.js";

// ─── robots.txt (RFC 9309) ───────────────────────────────────────────────────

interface RobotsRule {
  allow: boolean;
  pattern: string;
}

interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

export interface ParsedRobots {
  groups: RobotsGroup[];
  sitemaps: string[];
}

function splitLine(line: string): [string, string] | null {
  const content = line.replace(/#.*$/, "").trim();
  const idx = content.indexOf(":");
  if (idx < 0) return null;
  return [content.slice(0, idx).trim().toLowerCase(), content.slice(idx + 1).trim()];
}

export function parseRobots(text: string): ParsedRobots {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const line of text.split(/\r?\n/)) {
    const pair = splitLine(line);
    if (!pair) continue;
    const [field, value] = pair;
    if (field === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (current && (field === "allow" || field === "disallow")) {
      current.rules.push({ allow: field === "allow", pattern: value });
    }
  }
  return { groups, sitemaps };
}

/**
 * Whether a robots.txt rule matches a path: `*` for any characters, `$` for the end.
 *
 * Walked from left to right. A rule made into a regular expression let whoever wrote the
 * file stop this process for minutes with a line such as `/*a*a*a*a*Z$`.
 */
function patternMatches(pattern: string, path: string): boolean {
  if (pattern === "") return false;
  const anchored = pattern.endsWith("$");
  const [first = "", ...rest] = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  if (!path.startsWith(first)) return false;
  const last = rest.pop();
  if (last === undefined) return !anchored || path === first;
  let at = first.length;
  for (const part of rest) {
    const found = path.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return anchored
    ? path.length - last.length >= at && path.endsWith(last)
    : path.includes(last, at);
}

function groupFor(robots: ParsedRobots, userAgent: string): RobotsGroup | undefined {
  const token = userAgent.toLowerCase();
  const exact = robots.groups.find((g) => g.agents.some((a) => a !== "*" && token.includes(a)));
  return exact ?? robots.groups.find((g) => g.agents.includes("*"));
}

/** RFC 9309 §2.2.2: the most specific (longest) match wins; allow wins ties. */
export function isPathAllowed(robots: ParsedRobots, userAgent: string, path: string): boolean {
  const group = groupFor(robots, userAgent);
  if (!group) return true;
  let best: RobotsRule | null = null;
  for (const rule of group.rules) {
    if (!patternMatches(rule.pattern, path)) continue;
    const longer = !best || rule.pattern.length > best.pattern.length;
    const tieAllow = best && rule.pattern.length === best.pattern.length && rule.allow;
    if (longer || tieAllow) best = rule;
  }
  return best ? best.allow : true;
}

// ─── Sitemaps (sitemaps.org) ─────────────────────────────────────────────────

export interface ParsedSitemap {
  kind: "urlset" | "sitemapindex" | "invalid";
  locs: string[];
}

/** The tag name of a node's parent element, if it has one. */
function parentTag(node: MarkupElement["parent"] | MarkupElement): string | undefined {
  const parent = node?.parent;
  return parent && "name" in parent ? parent.name : undefined;
}

export function parseSitemap(xml: string): ParsedSitemap {
  const doc = parseXml(xml);
  const read = (root: string, entry: string) =>
    byTag(doc, "loc")
      .filter((loc) => parentTag(loc) === entry && parentTag(loc.parent) === root)
      .map((loc) => text(loc).trim())
      .filter((v) => v.length > 0);
  if (byTag(doc, "urlset").length > 0) return { kind: "urlset", locs: read("urlset", "url") };
  if (byTag(doc, "sitemapindex").length > 0) {
    return { kind: "sitemapindex", locs: read("sitemapindex", "sitemap") };
  }
  return { kind: "invalid", locs: [] };
}

// ─── HTML signals ────────────────────────────────────────────────────────────

export interface PageSignals {
  canonicals: string[];
  metaRobots: string[];
  visibleText: string;
  jsonLd: string[];
  title: string;
  h1: string;
  hasPasswordInput: boolean;
  links: string[];
  /** The followable links again, with their place on the page. */
  anchors: PageAnchor[];
  /** The document's `<base href>`, from which its relative links start. */
  base: string | null;
}

export function extractPageSignals(html: string): PageSignals {
  const doc = parseHtml(html);
  const lowerAttr = (el: MarkupElement, name: string) => (attr(el, name) ?? "").toLowerCase();
  const firstText = (tag: string) => text(byTag(doc, tag).slice(0, 1)).trim();
  const canonicals = byTag(doc, "link")
    .filter((el) => lowerAttr(el, "rel").split(/\s+/).includes("canonical"))
    .map((el) => attr(el, "href") ?? "");
  const metaRobots = byTag(doc, "meta")
    .filter((el) => ["robots", "googlebot", "bingbot"].includes(lowerAttr(el, "name")))
    .map((el) => lowerAttr(el, "content"));
  const jsonLd = byTag(doc, "script")
    .filter((el) => lowerAttr(el, "type") === "application/ld+json")
    .map((el) => text(el));
  const title = firstText("title");
  const h1 = firstText("h1");
  const hasPasswordInput = byTag(doc, "input").some((el) => lowerAttr(el, "type") === "password");
  const links = byTag(doc, "a").flatMap((el) => attr(el, "href") ?? []);
  const anchors = readPageAnchors(doc);
  const base = byTag(doc, "base").find((el) => attr(el, "href") !== undefined);
  for (const el of byTag(doc, "script", "style", "template")) remove(el);
  const visibleText = text(byTag(doc, "body")).replace(/\s+/g, " ").trim();
  return {
    canonicals,
    metaRobots,
    visibleText,
    jsonLd,
    title,
    h1,
    hasPasswordInput,
    links,
    anchors,
    base: (base && attr(base, "href")) ?? null,
  };
}

/** Directive tokens from meta robots or X-Robots-Tag values ("googlebot: noindex" too). */
export function directiveTokens(values: string[]): Set<string> {
  const tokens = new Set<string>();
  for (const value of values) {
    for (const part of value.toLowerCase().split(",")) {
      const token = part.includes(":") ? part.slice(part.lastIndexOf(":") + 1) : part;
      if (token.trim()) tokens.add(token.trim());
    }
  }
  return tokens;
}

export function blocksIndexing(tokens: Set<string>): boolean {
  return tokens.has("noindex") || tokens.has("none");
}

/** Normalized path used to compare a canonical with the page that declares it. */
export function normalizedPath(url: URL): string {
  const path = url.pathname.replace(/\/index\.html?$/, "/");
  return path.length > 1 ? path.replace(/\/$/, "") : path;
}

export function contentFingerprint(signals: Pick<PageSignals, "title" | "h1">): string {
  return `${signals.title}|${signals.h1}`.toLowerCase().replace(/\s+/g, " ").trim();
}
