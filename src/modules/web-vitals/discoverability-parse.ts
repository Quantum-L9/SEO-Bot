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

import * as cheerio from "cheerio";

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

function patternMatches(pattern: string, path: string): boolean {
  if (pattern === "") return false;
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}${anchored ? "$" : ""}`).test(path);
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

export function parseSitemap(xml: string): ParsedSitemap {
  const $ = cheerio.load(xml, { xml: true });
  const read = (selector: string) =>
    $(selector)
      .map((_, el) => $(el).text().trim())
      .get()
      .filter((v: string) => v.length > 0);
  if ($("urlset").length > 0) return { kind: "urlset", locs: read("urlset > url > loc") };
  if ($("sitemapindex").length > 0) {
    return { kind: "sitemapindex", locs: read("sitemapindex > sitemap > loc") };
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
}

export function extractPageSignals(html: string): PageSignals {
  const $ = cheerio.load(html);
  const canonicals = $("link[rel]")
    .filter((_, el) => ($(el).attr("rel") ?? "").toLowerCase().split(/\s+/).includes("canonical"))
    .map((_, el) => $(el).attr("href") ?? "")
    .get();
  const metaRobots = $("meta[name]")
    .filter((_, el) =>
      ["robots", "googlebot", "bingbot"].includes(($(el).attr("name") ?? "").toLowerCase()),
    )
    .map((_, el) => ($(el).attr("content") ?? "").toLowerCase())
    .get();
  const jsonLd = $('script[type="application/ld+json"]')
    .map((_, el) => $(el).text())
    .get();
  const title = $("title").first().text().trim();
  const h1 = $("h1").first().text().trim();
  const hasPasswordInput = $('input[type="password"]').length > 0;
  const links = $("a[href]")
    .map((_, el) => $(el).attr("href") ?? "")
    .get();
  $("script, style, template").remove();
  const visibleText = $("body").text().replace(/\s+/g, " ").trim();
  return { canonicals, metaRobots, visibleText, jsonLd, title, h1, hasPasswordInput, links };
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
