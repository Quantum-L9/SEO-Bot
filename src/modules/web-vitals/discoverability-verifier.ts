/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Post-deploy discoverability verifier (campaign 10, lane 2).
 *
 * Runs every check of Website-Bot's discoverability check contract, in `url`
 * mode, against the live production origin declared in the client's site spec.
 * Requests are anonymous (no cookie, no Authorization header) and page
 * requests do not follow redirects, matching Website-Bot's `urlSource`.
 * Authenticated content is never requested.
 *
 * Every finding names the contract check id, the URL and the evidence. A check
 * that cannot be evaluated is a `not_run` finding, never a pass. A contract
 * check this verifier does not implement is reported `not_run` too.
 *
 * Beyond the contract, the verifier fetches a cross-origin canonical and
 * compares it with the page, so a canonical host that serves another site (the
 * QAP case) is evidenced. That evidence is reported under `page.canonical`,
 * which the cross-origin canonical already violates; it adds no rule.
 */

import {
  type CheckId,
  type DiscoverabilityContract,
  unsupportedChecks,
} from "./discoverability-contract.js";
import {
  blocksIndexing,
  contentFingerprint,
  directiveTokens,
  extractPageSignals,
  isPathAllowed,
  type PageSignals,
  type ParsedRobots,
  parseRobots,
  parseSitemap,
} from "./discoverability-parse.js";
import type { SitePage, SiteSpec } from "./discoverability-site-spec.js";

export interface DiscoverabilityFinding {
  checkId: string;
  url: string;
  status: "fail" | "not_run";
  detail: string;
}

export interface DiscoverabilityReport {
  origin: string;
  contractVersion: string;
  checkedAt: string;
  pagesChecked: number;
  /** Sitemap files robots.txt names on the production origin. */
  sitemapFiles: string[];
  /** <loc> URLs the sitemaps list. */
  sitemapUrls: string[];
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
  headers: Headers;
  body: string;
}

const USER_AGENT = "L9-SEO-Bot-Discoverability/1.0 (+read-only verifier)";
const MAX_BODY_CHARS = 2_000_000;
const MAX_SITEMAPS = 20;

class VerifierRun {
  readonly findings: DiscoverabilityFinding[] = [];
  readonly origin: URL;
  robots: ParsedRobots | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly cache = new Map<string, Promise<Fetched | null>>();

  constructor(
    readonly contract: DiscoverabilityContract,
    readonly spec: SiteSpec,
    deps: VerifierDeps,
  ) {
    this.origin = new URL(spec.origin);
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  fail(checkId: CheckId, url: string, detail: string) {
    this.findings.push({ checkId, url, status: "fail", detail });
  }

  notRun(checkId: string, url: string, detail: string) {
    this.findings.push({ checkId, url, status: "not_run", detail });
  }

  pageUrl(path: string): string {
    return new URL(path, this.origin).href;
  }

  indexablePages(): SitePage[] {
    return this.spec.pages.filter((p) => p.indexable && !p.protected);
  }

  /** Robots and sitemaps follow redirects (RFC 9309 §2.3.1.2); pages do not. */
  get(url: string, redirect: "follow" | "manual"): Promise<Fetched | null> {
    const key = `${redirect} ${url}`;
    let pending = this.cache.get(key);
    if (!pending) {
      pending = this.fetchAnonymously(url, redirect);
      this.cache.set(key, pending);
    }
    return pending;
  }

  private async fetchAnonymously(
    url: string,
    redirect: "follow" | "manual",
  ): Promise<Fetched | null> {
    try {
      const response = await this.fetchImpl(url, {
        redirect,
        credentials: "omit",
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xml,text/plain,*/*" },
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await response.text()).slice(0, MAX_BODY_CHARS);
      return { status: response.status, headers: response.headers, body };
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

function crawlerTokens(run: VerifierRun): string[] {
  const blocked = new Set(run.spec.blocked_crawlers.map((c) => c.toLowerCase()));
  return ["*", ...run.contract.crawlers.map((c) => c.token)].filter(
    (t) => !blocked.has(t.toLowerCase()),
  );
}

function pathOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

// ─── robots.* ────────────────────────────────────────────────────────────────

function checkRobotsAllows(run: VerifierRun, robotsUrl: string, robots: ParsedRobots) {
  const paths = [
    ...new Set(["/", ...run.indexablePages().map((p) => pathOf(run.pageUrl(p.path)))]),
  ];
  for (const token of crawlerTokens(run)) {
    const denied = paths.filter((path) => !isPathAllowed(robots, token, path));
    if (denied.length > 0) {
      run.fail(
        "robots.allows_crawlers",
        robotsUrl,
        `${token} is disallowed from ${denied.join(", ")}`,
      );
    }
  }
}

function checkRobotsSitemaps(run: VerifierRun, robotsUrl: string, robots: ParsedRobots) {
  if (robots.sitemaps.length === 0) {
    run.fail("robots.names_sitemap", robotsUrl, "robots.txt names no Sitemap");
  }
  for (const sitemap of robots.sitemaps.filter((s) => !run.isOnOrigin(s))) {
    run.fail(
      "robots.names_sitemap",
      robotsUrl,
      `Sitemap ${sitemap} is not an absolute URL on ${run.origin.origin}`,
    );
  }
}

async function checkRobots(run: VerifierRun): Promise<void> {
  const url = run.pageUrl("/robots.txt");
  const res = await run.get(url, "follow");
  if (res?.status !== 200) {
    run.fail("robots.present", url, `robots.txt returned ${res?.status ?? "no response"}`);
    run.notRun("robots.allows_crawlers", url, "robots.txt unavailable");
    run.notRun("robots.names_sitemap", url, "robots.txt unavailable");
    return;
  }
  run.robots = parseRobots(res.body);
  checkRobotsAllows(run, url, run.robots);
  checkRobotsSitemaps(run, url, run.robots);
}

// ─── sitemap.* ───────────────────────────────────────────────────────────────

async function readSitemap(run: VerifierRun, url: string, depth: number, locs: string[]) {
  const res = await run.get(url, "follow");
  if (res?.status !== 200) {
    run.fail("sitemap.present", url, `sitemap returned ${res?.status ?? "no response"}`);
    return;
  }
  const parsed = parseSitemap(res.body);
  if (parsed.kind === "invalid") {
    run.fail("sitemap.present", url, "document is neither a urlset nor a sitemapindex");
    return;
  }
  if (parsed.kind === "urlset") {
    locs.push(...parsed.locs);
    return;
  }
  if (depth > 0) {
    run.fail("sitemap.present", url, "a sitemap index lists another sitemap index");
    return;
  }
  for (const child of parsed.locs.slice(0, MAX_SITEMAPS)) {
    if (run.isOnOrigin(child)) await readSitemap(run, child, depth + 1, locs);
    else
      run.fail("sitemap.urls_on_origin", url, `index lists ${child}, not on ${run.origin.origin}`);
  }
}

async function checkSitemaps(run: VerifierRun): Promise<string[] | null> {
  const named = (run.robots?.sitemaps ?? [])
    .filter((s) => run.isOnOrigin(s))
    .slice(0, MAX_SITEMAPS);
  if (named.length === 0) {
    const url = run.pageUrl("/robots.txt");
    for (const id of ["sitemap.present", "sitemap.urls_on_origin", "sitemap.exact_indexable_set"]) {
      run.notRun(id, url, "robots.txt names no sitemap on the production origin");
    }
    return null;
  }
  const locs: string[] = [];
  for (const url of named) await readSitemap(run, url, 0, locs);
  for (const loc of locs.filter((l) => !run.isOnOrigin(l))) {
    run.fail("sitemap.urls_on_origin", loc, `${loc} is not on ${run.origin.origin}`);
  }
  return locs;
}

function canonicalHref(raw: string): string {
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
}

function checkExactIndexableSet(run: VerifierRun, locs: string[]) {
  const expected = new Set(run.indexablePages().map((p) => run.pageUrl(p.path)));
  const listed = new Set(locs.map(canonicalHref));
  for (const url of expected) {
    if (!listed.has(url)) {
      run.fail("sitemap.exact_indexable_set", url, "indexable page missing from the sitemap");
    }
  }
  for (const url of listed) {
    if (!expected.has(url)) {
      run.fail("sitemap.exact_indexable_set", url, "listed but not a declared indexable page");
    }
  }
}

// ─── page.* ──────────────────────────────────────────────────────────────────

function noindexIn(values: string[]): boolean {
  return blocksIndexing(directiveTokens(values));
}

function checkPublic200(run: VerifierRun, url: string, res: Fetched | null): res is Fetched {
  if (!res) {
    run.notRun("page.public_200", url, "no response from the production origin");
    return false;
  }
  if (res.status !== 200) {
    const location = res.headers.get("location");
    const target = location ? ` → ${location}` : "";
    run.fail("page.public_200", url, `anonymous request answered ${res.status}${target}`);
    return false;
  }
  return true;
}

function checkLoginWall(run: VerifierRun, url: string, res: Fetched, signals: PageSignals) {
  const challenge = res.headers.get("www-authenticate");
  if (challenge) run.fail("page.no_login_wall", url, `WWW-Authenticate: ${challenge}`);
  if (signals.hasPasswordInput) run.fail("page.no_login_wall", url, "HTML has a password field");
}

function checkDirectives(
  run: VerifierRun,
  page: SitePage,
  url: string,
  res: Fetched,
  signals: PageSignals,
) {
  const header = res.headers.get("x-robots-tag");
  const meta = noindexIn(signals.metaRobots);
  const head = noindexIn(header ? [header] : []);
  if (meta !== head) {
    const metaText = signals.metaRobots.join(" | ");
    run.fail(
      "page.indexing_directives",
      url,
      `meta robots "${metaText}" and X-Robots-Tag "${header ?? ""}" disagree on noindex`,
    );
  }
  if (page.indexable && meta) {
    run.fail("page.indexing_directives", url, "indexable page has noindex in meta robots");
  }
  if (page.indexable && head) {
    run.fail("page.indexing_directives", url, "indexable page has noindex in X-Robots-Tag");
  }
  if (!page.indexable && !meta && !head) {
    run.fail("page.indexing_directives", url, "declared non-indexable page carries no noindex");
  }
}

/** Returns a cross-origin absolute canonical, for the origin-content evidence. */
function checkCanonical(run: VerifierRun, url: string, signals: PageSignals): string | null {
  if (signals.canonicals.length !== 1) {
    const count = signals.canonicals.length;
    run.fail("page.canonical", url, `${count} canonical links (exactly one required)`);
    return null;
  }
  const href = signals.canonicals[0] ?? "";
  let canonical: URL;
  try {
    canonical = new URL(href);
  } catch {
    run.fail("page.canonical", url, `canonical "${href}" is not an absolute URL`);
    return null;
  }
  if (canonical.origin !== run.origin.origin) {
    run.fail("page.canonical", url, `canonical ${href} is not on ${run.origin.origin}`);
    return /^https?:$/.test(canonical.protocol) ? canonical.href : null;
  }
  if (canonical.href !== url) run.fail("page.canonical", url, `canonical ${href} is not this page`);
  return null;
}

async function checkCanonicalOrigin(
  run: VerifierRun,
  url: string,
  signals: PageSignals,
  canonical: string,
) {
  const res = await run.get(canonical, "manual");
  if (res?.status !== 200) {
    const status = res?.status ?? "no response";
    run.fail("page.canonical", url, `canonical ${canonical} answered ${status}`);
    return;
  }
  const remote = extractPageSignals(res.body);
  if (contentFingerprint(remote) !== contentFingerprint(signals)) {
    run.fail(
      "page.canonical",
      url,
      `canonical origin serves different content: ${canonical} has "${remote.title}" / "${remote.h1}", the page has "${signals.title}" / "${signals.h1}"`,
    );
  }
}

function linksToOtherIndexablePage(run: VerifierRun, url: string, signals: PageSignals): boolean {
  const others = new Set(
    run
      .indexablePages()
      .map((p) => run.pageUrl(p.path))
      .filter((u) => u !== url),
  );
  return signals.links.some((href) => {
    try {
      return others.has(new URL(href, url).href);
    } catch {
      return false;
    }
  });
}

function checkNoJsContent(run: VerifierRun, url: string, signals: PageSignals) {
  if (!signals.h1) run.fail("page.no_js_content", url, "no non-empty h1 without JavaScript");
  const min = run.contract.thresholds.min_body_text_chars;
  const chars = signals.visibleText.length;
  if (chars < min) {
    run.fail(
      "page.no_js_content",
      url,
      `${chars} body text chars without JavaScript; minimum ${min}`,
    );
  }
  if (run.indexablePages().length > 1 && !linksToOtherIndexablePage(run, url, signals)) {
    run.fail("page.no_js_content", url, "no <a href> to another declared indexable page");
  }
}

// ─── jsonld.* ────────────────────────────────────────────────────────────────

type JsonLdNode = Record<string, unknown>;

function jsonLdNodes(value: unknown): JsonLdNode[] {
  if (Array.isArray(value)) return value.flatMap(jsonLdNodes);
  if (typeof value !== "object" || value === null) return [];
  const node = value as JsonLdNode;
  const graph = node["@graph"];
  return Array.isArray(graph) ? [node, ...graph.flatMap(jsonLdNodes)] : [node];
}

function typesOf(node: JsonLdNode): string[] {
  const type = node["@type"];
  if (typeof type === "string") return [type];
  return Array.isArray(type) ? type.filter((t): t is string => typeof t === "string") : [];
}

function parseJsonLd(run: VerifierRun, url: string, signals: PageSignals): JsonLdNode[] {
  const nodes: JsonLdNode[] = [];
  for (const block of signals.jsonLd) {
    try {
      nodes.push(...jsonLdNodes(JSON.parse(block)));
    } catch (error) {
      const reason = error instanceof Error ? error.message : "invalid";
      run.fail("jsonld.valid", url, `unparseable JSON-LD: ${reason}`);
    }
  }
  return nodes;
}

type FactKind = "organization" | "website";

function factKind(run: VerifierRun, node: JsonLdNode): FactKind | null {
  const types = typesOf(node);
  if (types.some((t) => run.contract.jsonld.organization_types.includes(t))) return "organization";
  return types.includes("WebSite") ? "website" : null;
}

function checkRequiredTypes(run: VerifierRun, url: string, nodes: JsonLdNode[]) {
  const present = new Set(nodes.flatMap(typesOf));
  const orgTypes = run.contract.jsonld.organization_types;
  for (const required of run.contract.jsonld.required_types) {
    const satisfied = orgTypes.includes(required)
      ? orgTypes.some((t) => present.has(t))
      : present.has(required);
    if (!satisfied) run.fail("jsonld.required_types", url, `no ${required} node`);
  }
}

/** Every fact value seen per `kind.prop`, with the first URL that showed it. */
type FactLedger = Map<string, Map<string, string>>;

function recordFact(ledger: FactLedger, key: string, value: string, url: string) {
  const values = ledger.get(key) ?? new Map<string, string>();
  if (!values.has(value)) values.set(value, url);
  ledger.set(key, values);
}

function checkFacts(run: VerifierRun, url: string, nodes: JsonLdNode[], ledger: FactLedger) {
  for (const node of nodes) {
    const kind = factKind(run, node);
    if (!kind) continue;
    const declared = run.spec[kind];
    for (const prop of run.contract.jsonld.fact_properties.filter((p) => p in node)) {
      const seen = JSON.stringify(node[prop]);
      const expected = JSON.stringify(declared[prop]);
      if (!(prop in declared)) {
        run.fail("jsonld.facts", url, `${kind}.${prop} is not declared in the site spec`);
      } else if (seen !== expected) {
        run.fail(
          "jsonld.facts",
          url,
          `${kind}.${prop} is ${seen}; the site spec declares ${expected}`,
        );
      }
      recordFact(ledger, `${kind}.${prop}`, seen, url);
    }
  }
}

function checkFactConsistency(run: VerifierRun, ledger: FactLedger) {
  for (const [key, values] of ledger) {
    if (values.size > 1) {
      const variants = [...values].map(([value, url]) => `${value} (${url})`).join(" vs ");
      run.fail("jsonld.facts", run.origin.origin, `${key} differs across pages: ${variants}`);
    }
  }
}

// ─── per-page orchestration ──────────────────────────────────────────────────

const PUBLIC_PAGE_CHECKS: CheckId[] = ["page.no_login_wall", "page.indexing_directives"];
const INDEXABLE_PAGE_CHECKS: CheckId[] = [
  "page.canonical",
  "page.no_js_content",
  "jsonld.valid",
  "jsonld.required_types",
  "jsonld.facts",
];

async function checkIndexablePage(
  run: VerifierRun,
  url: string,
  signals: PageSignals,
  ledger: FactLedger,
) {
  const crossOrigin = checkCanonical(run, url, signals);
  checkNoJsContent(run, url, signals);
  const nodes = parseJsonLd(run, url, signals);
  checkRequiredTypes(run, url, nodes);
  checkFacts(run, url, nodes, ledger);
  if (crossOrigin) await checkCanonicalOrigin(run, url, signals, crossOrigin);
}

async function checkPublicPage(run: VerifierRun, page: SitePage, ledger: FactLedger) {
  const url = run.pageUrl(page.path);
  const res = await run.get(url, "manual");
  if (!checkPublic200(run, url, res)) {
    const skipped = page.indexable
      ? [...PUBLIC_PAGE_CHECKS, ...INDEXABLE_PAGE_CHECKS]
      : PUBLIC_PAGE_CHECKS;
    for (const id of skipped) run.notRun(id, url, "page did not answer 200 anonymously");
    return;
  }
  const signals = extractPageSignals(res.body);
  checkLoginWall(run, url, res, signals);
  checkDirectives(run, page, url, res, signals);
  if (page.indexable) await checkIndexablePage(run, url, signals, ledger);
}

async function checkProtectedPage(run: VerifierRun, page: SitePage, sitemapUrls: Set<string>) {
  const url = run.pageUrl(page.path);
  if (sitemapUrls.has(url))
    run.fail("protected.kept", url, "protected page is listed in the sitemap");
  const res = await run.get(url, "manual");
  if (!res) {
    run.notRun("protected.kept", url, "no response from the production origin");
    return;
  }
  if (run.contract.protected_statuses.includes(res.status)) return;
  const header = res.headers.get("x-robots-tag");
  const meta = res.status === 200 ? extractPageSignals(res.body).metaRobots : [];
  if (!noindexIn([...meta, ...(header ? [header] : [])])) {
    const allowed = run.contract.protected_statuses.join("/");
    run.fail(
      "protected.kept",
      url,
      `anonymous request answered ${res.status}, not one of ${allowed}, without noindex`,
    );
  }
}

// ─── entry point ─────────────────────────────────────────────────────────────

export async function verifyDiscoverability(
  contract: DiscoverabilityContract,
  spec: SiteSpec,
  deps: VerifierDeps = {},
): Promise<DiscoverabilityReport> {
  const run = new VerifierRun(contract, spec, deps);
  for (const id of unsupportedChecks(contract)) {
    run.notRun(id, run.origin.origin, "contract check not implemented by this SEO-Bot version");
  }
  await checkRobots(run);
  const locs = await checkSitemaps(run);
  if (locs) checkExactIndexableSet(run, locs);
  const sitemapUrls = new Set((locs ?? []).map(canonicalHref));
  const ledger: FactLedger = new Map();
  for (const page of spec.pages.filter((p) => !p.protected)) {
    await checkPublicPage(run, page, ledger);
  }
  checkFactConsistency(run, ledger);
  for (const page of spec.pages.filter((p) => p.protected)) {
    await checkProtectedPage(run, page, sitemapUrls);
  }
  const failedUrls = new Set(run.findings.map((f) => f.url));
  return {
    origin: run.origin.origin,
    contractVersion: contract.version,
    checkedAt: (deps.now ?? (() => new Date()))().toISOString(),
    pagesChecked: spec.pages.length,
    sitemapFiles: (run.robots?.sitemaps ?? []).filter((u) => run.isOnOrigin(u)),
    sitemapUrls: [...sitemapUrls],
    indexableUrls: run
      .indexablePages()
      .map((p) => run.pageUrl(p.path))
      .filter((u) => !failedUrls.has(u)),
    findings: run.findings,
    status: run.findings.length === 0 ? "pass" : "fail",
  };
}
