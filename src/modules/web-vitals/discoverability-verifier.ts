/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Post-deploy discoverability verifier (campaign 10, lane 2).
 *
 * Re-verifies, against the live production origin, the obligations the shared
 * discoverability contract names. It is read-only and anonymous: requests carry
 * no cookie or Authorization header and never ask for authenticated content.
 * Each violation becomes a finding with the contract's rule id, the URL and the
 * evidence. Missing evidence is a finding, never a pass.
 */

import {
  type DiscoverabilityContract,
  type DiscoverabilityObligation,
  ruleFor,
} from "./discoverability-contract.js";
import {
  blocksIndexing,
  contentFingerprint,
  directiveTokens,
  extractPageSignals,
  isPathAllowed,
  normalizedPath,
  type PageSignals,
  type ParsedRobots,
  parseRobots,
  parseSitemap,
} from "./discoverability-parse.js";

export interface DiscoverabilityFinding {
  ruleId: string;
  obligation: DiscoverabilityObligation;
  severity: "blocking" | "warning";
  url: string;
  check: string;
  evidence: string;
}

/** What the client declares about its site; private routes are never crawled as public. */
export interface SiteDeclaration {
  productionOrigin: string;
  publicPaths: string[];
  privatePaths: string[];
  noindexPaths: string[];
}

export interface DiscoverabilityReport {
  origin: string;
  contractVersion: string;
  checkedAt: string;
  pagesChecked: number;
  sitemapUrl: string | null;
  indexableUrls: string[];
  findings: DiscoverabilityFinding[];
  status: "pass" | "fail";
}

export interface VerifierDeps {
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

interface Fetched {
  status: number;
  finalUrl: string;
  headers: Headers;
  body: string;
}

const USER_AGENT = "L9-SEO-Bot-Discoverability/1.0 (+read-only verifier)";
const MAX_BODY_CHARS = 2_000_000;
const MAX_CHILD_SITEMAPS = 10;

class VerifierRun {
  readonly findings: DiscoverabilityFinding[] = [];
  /** Set by the robots check; null when robots.txt could not be read. */
  robots: ParsedRobots | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly cache = new Map<string, Promise<Fetched | null>>();

  constructor(
    readonly contract: DiscoverabilityContract,
    readonly origin: URL,
    deps: VerifierDeps,
  ) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  report(obligation: DiscoverabilityObligation, url: string, check: string, evidence: string) {
    const rule = ruleFor(this.contract, obligation);
    this.findings.push({
      ruleId: rule.id,
      obligation,
      severity: rule.severity,
      url,
      check,
      evidence,
    });
  }

  get(url: string): Promise<Fetched | null> {
    let pending = this.cache.get(url);
    if (!pending) {
      pending = this.fetchAnonymously(url);
      this.cache.set(url, pending);
    }
    return pending;
  }

  private async fetchAnonymously(url: string): Promise<Fetched | null> {
    try {
      const response = await this.fetchImpl(url, {
        redirect: "follow",
        credentials: "omit",
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xml,text/plain,*/*" },
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await response.text()).slice(0, MAX_BODY_CHARS);
      return {
        status: response.status,
        finalUrl: response.url || url,
        headers: response.headers,
        body,
      };
    } catch {
      return null;
    }
  }

  isOnOrigin(raw: string): boolean {
    try {
      return new URL(raw).origin === this.origin.origin;
    } catch {
      return false;
    }
  }
}

// ─── robots.txt ──────────────────────────────────────────────────────────────

function crawlerAgents(run: VerifierRun): string[] {
  return [
    "*",
    ...run.contract.parameters.search_crawler_user_agents,
    ...run.contract.parameters.ai_crawler_user_agents,
  ];
}

/**
 * Robots permission for one public page. Agents already blocked from "/" were
 * reported by the robots check; this reports the ones blocked only from this
 * page's path (for example `Disallow: /services`). Returns false when any is.
 */
function checkPageRobots(run: VerifierRun, url: string): boolean {
  const robots = run.robots;
  if (!robots) return true; // robots.txt unreadable: already a blocking finding
  const target = new URL(url);
  const path = `${target.pathname}${target.search}`;
  const blocked = crawlerAgents(run).filter((a) => !isPathAllowed(robots, a, path));
  for (const agent of blocked.filter((a) => isPathAllowed(robots, a, "/"))) {
    run.report("robots", url, "page_blocked", `user-agent ${agent} is disallowed from ${path}`);
  }
  return blocked.length === 0;
}

async function checkRobots(run: VerifierRun): Promise<ParsedRobots | null> {
  const url = new URL("/robots.txt", run.origin).href;
  const res = await run.get(url);
  if (res?.status !== 200) {
    run.report("robots", url, "missing", `robots.txt returned ${res?.status ?? "no response"}`);
    return null;
  }
  const robots = parseRobots(res.body);
  if (robots.sitemaps.length === 0) {
    run.report("robots", url, "no_sitemap_directive", "robots.txt names no Sitemap");
  }
  for (const sitemap of robots.sitemaps.filter((s) => !run.isOnOrigin(s))) {
    run.report(
      "robots",
      url,
      "sitemap_wrong_domain",
      `Sitemap ${sitemap} is not on ${run.origin.origin}`,
    );
  }
  for (const agent of crawlerAgents(run).filter((a) => !isPathAllowed(robots, a, "/"))) {
    run.report("robots", url, "crawler_blocked", `user-agent ${agent} is disallowed from /`);
  }
  run.robots = robots;
  return robots;
}

// ─── sitemap ─────────────────────────────────────────────────────────────────

async function readSitemapLocs(
  run: VerifierRun,
  url: string,
  depth: number,
): Promise<string[] | null> {
  const res = await run.get(url);
  if (res?.status !== 200) {
    run.report("sitemap", url, "missing", `sitemap returned ${res?.status ?? "no response"}`);
    return null;
  }
  const parsed = parseSitemap(res.body);
  if (parsed.kind === "invalid") {
    run.report("sitemap", url, "invalid", "document is neither a urlset nor a sitemapindex");
    return null;
  }
  if (parsed.kind === "urlset") return parsed.locs;
  if (depth > 0) {
    run.report("sitemap", url, "nested_index", "sitemap index nests another index");
    return [];
  }
  const locs: string[] = [];
  for (const child of parsed.locs.slice(0, MAX_CHILD_SITEMAPS)) {
    locs.push(...((await readSitemapLocs(run, child, depth + 1)) ?? []));
  }
  return locs;
}

async function checkSitemap(
  run: VerifierRun,
  robots: ParsedRobots | null,
): Promise<{ url: string; locs: string[] } | null> {
  const declared = robots?.sitemaps.find((s) => run.isOnOrigin(s));
  const url = declared ?? new URL("/sitemap.xml", run.origin).href;
  const locs = await readSitemapLocs(run, url, 0);
  if (!locs) return null;
  if (locs.length === 0) run.report("sitemap", url, "empty", "sitemap lists no URLs");
  for (const loc of locs.filter((l) => !run.isOnOrigin(l))) {
    run.report("sitemap", url, "wrong_domain", `${loc} is not on ${run.origin.origin}`);
  }
  return { url, locs: locs.filter((l) => run.isOnOrigin(l)) };
}

// ─── per-page checks ─────────────────────────────────────────────────────────

const LOGIN_PATH = /\/(login|log-in|signin|sign-in|sso|auth|oauth)(\/|$|\?)/i;

function checkAnonymousAccess(run: VerifierRun, url: string, res: Fetched | null): res is Fetched {
  if (!res) {
    run.report("anonymous_access", url, "unreachable", "no response from the production origin");
    return false;
  }
  if (res.status !== 200) {
    run.report("anonymous_access", url, "status", `anonymous request returned ${res.status}`);
    return false;
  }
  if (!run.isOnOrigin(res.finalUrl) || LOGIN_PATH.test(new URL(res.finalUrl).pathname)) {
    run.report("anonymous_access", url, "redirected", `anonymous request ended at ${res.finalUrl}`);
    return false;
  }
  const lower = res.body.toLowerCase();
  const marker = run.contract.parameters.login_wall_markers.find((m) =>
    lower.includes(m.toLowerCase()),
  );
  if (marker || extractPageSignals(res.body).hasPasswordInput) {
    run.report(
      "anonymous_access",
      url,
      "login_wall",
      `login wall detected (${marker ?? "password input"})`,
    );
    return false;
  }
  return true;
}

function pageIsNoindex(res: Fetched, signals: PageSignals): boolean {
  const header = res.headers.get("x-robots-tag");
  return blocksIndexing(directiveTokens([...signals.metaRobots, ...(header ? [header] : [])]));
}

function checkDirectives(
  run: VerifierRun,
  url: string,
  res: Fetched,
  signals: PageSignals,
): boolean {
  const header = res.headers.get("x-robots-tag");
  const meta = directiveTokens(signals.metaRobots);
  const head = directiveTokens(header ? [header] : []);
  if (blocksIndexing(meta))
    run.report(
      "robots_directives",
      url,
      "meta_noindex",
      `meta robots: ${signals.metaRobots.join(" | ")}`,
    );
  if (blocksIndexing(head))
    run.report("robots_directives", url, "header_noindex", `X-Robots-Tag: ${header}`);
  const disagree =
    signals.metaRobots.length > 0 &&
    header !== null &&
    blocksIndexing(meta) !== blocksIndexing(head);
  if (disagree) {
    run.report(
      "robots_directives",
      url,
      "disagree",
      `meta "${signals.metaRobots.join(" | ")}" vs header "${header}"`,
    );
  }
  return !blocksIndexing(meta) && !blocksIndexing(head);
}

/** Returns the absolute canonical when it is cross-origin, for the origin-content check. */
function checkCanonical(
  run: VerifierRun,
  url: string,
  signals: PageSignals,
): { selfCanonical: boolean; crossOrigin: string | null } {
  const fail = { selfCanonical: false, crossOrigin: null };
  if (signals.canonicals.length === 0) {
    run.report("canonical", url, "missing", "no link rel=canonical");
    return fail;
  }
  if (signals.canonicals.length > 1) {
    run.report(
      "canonical",
      url,
      "multiple",
      `${signals.canonicals.length} canonicals: ${signals.canonicals.join(", ")}`,
    );
    return fail;
  }
  const href = signals.canonicals[0] ?? "";
  if (!/^https?:\/\//i.test(href)) {
    run.report("canonical", url, "relative", `canonical "${href}" is not absolute`);
    return fail;
  }
  let canonical: URL;
  try {
    canonical = new URL(href);
  } catch {
    run.report("canonical", url, "malformed", `canonical "${href}" is not a valid URL`);
    return fail;
  }
  if (canonical.origin !== run.origin.origin) {
    run.report(
      "canonical",
      url,
      "cross_origin",
      `canonical ${href} is not on ${run.origin.origin}`,
    );
    return { selfCanonical: false, crossOrigin: href };
  }
  if (normalizedPath(canonical) !== normalizedPath(new URL(url))) {
    run.report("canonical", url, "not_self_referencing", `canonical ${href} names another page`);
    return fail;
  }
  return { selfCanonical: true, crossOrigin: null };
}

function checkNoJsHtml(run: VerifierRun, url: string, signals: PageSignals) {
  const min = run.contract.parameters.min_text_chars;
  if (signals.visibleText.length < min) {
    run.report(
      "no_js_html",
      url,
      "insufficient_text",
      `${signals.visibleText.length} visible chars without JavaScript; minimum ${min}`,
    );
  }
}

function jsonLdNodes(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(jsonLdNodes);
  if (typeof value !== "object" || value === null) return [];
  const node = value as Record<string, unknown>;
  const graph = node["@graph"];
  return Array.isArray(graph) ? [node, ...graph.flatMap(jsonLdNodes)] : [node];
}

/** True only when the @context's host is schema.org itself, not a URL that merely contains it. */
function isSchemaOrgContext(ctx: unknown): boolean {
  if (typeof ctx !== "string") return false;
  try {
    const { protocol, hostname } = new URL(ctx);
    return (
      /^https?:$/.test(protocol) && (hostname === "schema.org" || hostname === "www.schema.org")
    );
  } catch {
    return false;
  }
}

function checkJsonLdNode(
  run: VerifierRun,
  url: string,
  node: Record<string, unknown>,
  context: unknown,
) {
  const ctx = node["@context"] ?? context;
  if (!isSchemaOrgContext(ctx)) {
    run.report("json_ld", url, "no_schema_context", "JSON-LD node has no schema.org @context");
  }
  const nodeUrl = node.url;
  if (typeof nodeUrl === "string" && /^https?:/i.test(nodeUrl) && !run.isOnOrigin(nodeUrl)) {
    run.report(
      "json_ld",
      url,
      "inconsistent_url",
      `JSON-LD url ${nodeUrl} is not on ${run.origin.origin}`,
    );
  }
}

function checkJsonLd(run: VerifierRun, url: string, signals: PageSignals) {
  if (signals.jsonLd.length === 0) {
    run.report("json_ld", url, "missing", "no application/ld+json block");
    return;
  }
  for (const block of signals.jsonLd) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block);
    } catch (error) {
      run.report(
        "json_ld",
        url,
        "invalid_json",
        error instanceof Error ? error.message : "unparseable",
      );
      continue;
    }
    const nodes = jsonLdNodes(parsed);
    const context = nodes[0]?.["@context"];
    const typed = nodes.filter((n) => n["@type"] !== undefined);
    if (typed.length === 0)
      run.report("json_ld", url, "no_type", "JSON-LD block declares no @type");
    for (const node of typed) checkJsonLdNode(run, url, node, context);
  }
}

async function checkCanonicalOrigin(
  run: VerifierRun,
  url: string,
  signals: PageSignals,
  canonical: string,
) {
  const res = await run.get(canonical);
  if (res?.status !== 200) {
    run.report(
      "canonical_origin_content",
      url,
      "unreachable",
      `canonical ${canonical} returned ${res?.status ?? "no response"}`,
    );
    return;
  }
  const remote = extractPageSignals(res.body);
  if (contentFingerprint(remote) !== contentFingerprint(signals)) {
    run.report(
      "canonical_origin_content",
      url,
      "different_content",
      `canonical ${canonical} serves "${remote.title}" / "${remote.h1}"; page serves "${signals.title}" / "${signals.h1}"`,
    );
  }
}

interface PageOutcome {
  url: string;
  indexable: boolean;
}

async function checkPage(run: VerifierRun, url: string): Promise<PageOutcome> {
  const res = await run.get(url);
  if (!checkAnonymousAccess(run, url, res)) return { url, indexable: false };
  const signals = extractPageSignals(res.body);
  const crawlable = checkPageRobots(run, url);
  const indexableDirectives = checkDirectives(run, url, res, signals);
  const canonical = checkCanonical(run, url, signals);
  checkNoJsHtml(run, url, signals);
  checkJsonLd(run, url, signals);
  if (canonical.crossOrigin) await checkCanonicalOrigin(run, url, signals, canonical.crossOrigin);
  return { url, indexable: crawlable && indexableDirectives && canonical.selfCanonical };
}

// ─── private and non-indexable routes ────────────────────────────────────────

async function checkProtectedPath(
  run: VerifierRun,
  path: string,
  kind: "private" | "noindex",
  sitemapPaths: Set<string>,
) {
  const url = new URL(path, run.origin).href;
  if (sitemapPaths.has(normalizedPath(new URL(url)))) {
    run.report(
      "private_routes",
      url,
      "listed_in_sitemap",
      `${kind} route is listed in the sitemap`,
    );
  }
  const res = await run.get(url);
  if (res?.status !== 200) return; // refused, missing or unreachable: not exposed
  const protectedByRedirect =
    !run.isOnOrigin(res.finalUrl) || LOGIN_PATH.test(new URL(res.finalUrl).pathname);
  if (kind === "private" && protectedByRedirect) return;
  if (!pageIsNoindex(res, extractPageSignals(res.body))) {
    run.report(
      "private_routes",
      url,
      "publicly_indexable",
      `${kind} route answers 200 anonymously without noindex`,
    );
  }
}

// ─── entry point ─────────────────────────────────────────────────────────────

function pagesToCheck(run: VerifierRun, site: SiteDeclaration, sitemapLocs: string[]): string[] {
  const declared = (site.publicPaths.length > 0 ? site.publicPaths : ["/"]).map(
    (p) => new URL(p, run.origin).href,
  );
  const urls = [...new Set([...declared, ...sitemapLocs])];
  return urls.slice(0, run.contract.parameters.max_pages);
}

function checkSitemapMembership(
  run: VerifierRun,
  sitemapUrl: string,
  sitemapLocs: string[],
  outcomes: PageOutcome[],
) {
  const listed = new Set(sitemapLocs.map((l) => normalizedPath(new URL(l))));
  for (const outcome of outcomes) {
    const inSitemap = listed.has(normalizedPath(new URL(outcome.url)));
    if (outcome.indexable && !inSitemap) {
      run.report(
        "sitemap",
        sitemapUrl,
        "incomplete",
        `indexable canonical page ${outcome.url} is not listed`,
      );
    }
    if (!outcome.indexable && inSitemap) {
      run.report(
        "sitemap",
        sitemapUrl,
        "lists_non_indexable",
        `${outcome.url} is listed but is not an indexable canonical page`,
      );
    }
  }
}

export async function verifyDiscoverability(
  contract: DiscoverabilityContract,
  site: SiteDeclaration,
  deps: VerifierDeps = {},
): Promise<DiscoverabilityReport> {
  const origin = new URL(site.productionOrigin);
  const run = new VerifierRun(contract, origin, deps);
  const robots = await checkRobots(run);
  const sitemap = await checkSitemap(run, robots);
  const sitemapLocs = sitemap?.locs ?? [];
  const outcomes: PageOutcome[] = [];
  for (const url of pagesToCheck(run, site, sitemapLocs)) outcomes.push(await checkPage(run, url));
  if (sitemap) checkSitemapMembership(run, sitemap.url, sitemapLocs, outcomes);
  const sitemapPaths = new Set(sitemapLocs.map((l) => normalizedPath(new URL(l))));
  for (const path of site.privatePaths)
    await checkProtectedPath(run, path, "private", sitemapPaths);
  for (const path of site.noindexPaths)
    await checkProtectedPath(run, path, "noindex", sitemapPaths);
  return {
    origin: origin.origin,
    contractVersion: contract.version,
    checkedAt: (deps.now ?? (() => new Date()))().toISOString(),
    pagesChecked: outcomes.length,
    sitemapUrl: sitemap?.url ?? null,
    indexableUrls: outcomes.filter((o) => o.indexable).map((o) => o.url),
    findings: run.findings,
    status: run.findings.some((f) => f.severity === "blocking") ? "fail" : "pass",
  };
}
