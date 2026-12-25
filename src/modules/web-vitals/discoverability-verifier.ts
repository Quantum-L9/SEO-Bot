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
 * check this verifier can neither run nor map fails closed by name
 * (`DiscoverabilityContractUnmappedCheckError`); it is never a silent not-run.
 *
 * Contract transport ids (1.2.0 and later) are not re-implemented here: they
 * map to the transport surveillance module (`transport-checks.ts`, #213), and
 * report its real results under their contract ids. A failure is a finding. A
 * warning or an informational result (an absent HSTS header under 1.2.0, where
 * it is record-only; 1.3.0 requires it) is an advisory and fails nothing. A
 * surveillance-mode id is evaluated with the module's history; when that
 * history cannot be read it is an advisory, never a not-run failure.
 *
 * Beyond the contract, the verifier fetches a cross-origin canonical and
 * compares it with the page, so a canonical host that serves another site (the
 * QAP case) is evidenced. That evidence is reported under `page.canonical`,
 * which the cross-origin canonical already violates; it adds no rule.
 */

import { createHash } from "node:crypto";
import {
  guardedFetch,
  type HostLookup,
  hostSet,
  OutboundBlockedError,
  type OutboundPolicy,
} from "../../services/outbound-guard.js";
import {
  type CheckId,
  contractHstsMinMaxAge,
  contractTransportChecks,
  type DiscoverabilityContract,
  DiscoverabilityContractUnmappedCheckError,
  unmappedChecks,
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
import type { SitePage, SiteSpec } from "./discoverability-site-spec.js";
import {
  buildLiveLinkGraph,
  type LiveLinkGraph,
  type LivePage,
  MAX_LINK_PROBES,
  type ProbeResult,
  undeclaredTargets,
} from "./internal-link-graph.js";
import {
  type TransportDeps,
  type TransportReport,
  type TransportSeverity,
  verifyTransport,
} from "./transport-checks.js";

export interface DiscoverabilityFinding {
  checkId: string;
  url: string;
  status: "fail" | "not_run";
  detail: string;
}

/**
 * A contract check result that fails nothing: a transport warning or
 * informational result (certificate inside the warning window, a certificate
 * change, HSTS recorded absent under 1.2.0), or a surveillance id whose
 * history could not be read.
 */
export interface DiscoverabilityAdvisory {
  checkId: string;
  url: string;
  severity: Exclude<TransportSeverity, "critical">;
  detail: string;
  evidence?: Record<string, unknown>;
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
  /** sha256 of each indexable page body as verified: the submission content signature. */
  pageSignatures: Record<string, string>;
  findings: DiscoverabilityFinding[];
  /** Results that fail nothing (contract transport warnings and records). */
  advisories: DiscoverabilityAdvisory[];
  /** The transport module's own report, when the contract declares transport checks. */
  transport: TransportReport | null;
  /** How the site's pages link to each other. An observation: it fails nothing. */
  linkGraph: LiveLinkGraph;
  status: "pass" | "fail";
}

export interface VerifierDeps {
  fetchImpl?: typeof fetch;
  lookup?: HostLookup;
  /** Tests only: permit loopback destinations. */
  allowLoopback?: boolean;
  now?: () => Date;
  /**
   * Transport module dependencies (history store, client id, test TLS hooks).
   * Destination policy and the clock are this verifier's; the expiry windows
   * and the HSTS requirement are the contract's.
   */
  transport?: Omit<
    TransportDeps,
    | "fetchImpl"
    | "lookup"
    | "allowLoopback"
    | "now"
    | "warnDays"
    | "criticalDays"
    | "hstsMinMaxAgeSeconds"
  >;
}

interface Fetched {
  status: number;
  headers: Headers;
  body: string;
  /** The body was longer than is read, so what it lacks proves nothing. */
  cut: boolean;
}

const USER_AGENT_TOKEN = "L9-SEO-Bot-Discoverability";
const USER_AGENT = `${USER_AGENT_TOKEN}/1.0 (+read-only verifier)`;
const MAX_BODY_CHARS = 2_000_000;
const MAX_SITEMAPS = 20;
const LINK_PROBES_AT_ONCE = 5;

class VerifierRun {
  readonly findings: DiscoverabilityFinding[] = [];
  readonly origin: URL;
  robots: ParsedRobots | null = null;
  readonly signatures: Record<string, string> = {};
  /** Every public page as read, for the link graph. */
  readonly livePages: LivePage[] = [];
  /** The production host and the client's declared aliases: all this run may reach. */
  readonly declaredHosts: ReadonlySet<string>;
  private readonly policy: OutboundPolicy;
  private readonly cache = new Map<string, Promise<Fetched | null>>();
  private readonly failures = new Map<string, string>();

  constructor(
    readonly contract: DiscoverabilityContract,
    readonly spec: SiteSpec,
    deps: VerifierDeps,
  ) {
    this.origin = new URL(spec.origin);
    this.declaredHosts = hostSet([this.origin.hostname, ...spec.aliases]);
    this.policy = {
      allowedHosts: this.declaredHosts,
      fetchImpl: deps.fetchImpl,
      lookup: deps.lookup,
      allowLoopback: deps.allowLoopback,
    };
  }

  /** "HTTP <status>", or why there was no response (including a guard refusal). */
  outcome(url: string, res: Fetched | null): string {
    if (res) return `HTTP ${res.status}`;
    return this.failures.get(url) ?? "no response";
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
      const init = {
        redirect,
        credentials: "omit" as const,
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xml,text/plain,*/*" },
        signal: AbortSignal.timeout(15_000),
      };
      const response = await guardedFetch(url, init, this.policy);
      const text = await response.text();
      return {
        status: response.status,
        headers: response.headers,
        body: text.slice(0, MAX_BODY_CHARS),
        cut: text.length > MAX_BODY_CHARS,
      };
    } catch (error) {
      const reason =
        error instanceof OutboundBlockedError
          ? error.message
          : `no response (${error instanceof Error ? error.message : String(error)})`;
      this.failures.set(url, reason);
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
    run.fail("robots.present", url, `robots.txt: ${run.outcome(url, res)}`);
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
    run.fail("sitemap.present", url, `sitemap: ${run.outcome(url, res)}`);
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
    run.notRun("page.public_200", url, run.outcome(url, res));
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
    run.fail("page.canonical", url, `canonical ${canonical}: ${run.outcome(canonical, res)}`);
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
  // Fetch a cross-origin canonical only when it is a host the client declared;
  // an undeclared one already fails page.canonical and is never requested.
  if (crossOrigin && run.declaredHosts.has(new URL(crossOrigin).hostname.toLowerCase())) {
    await checkCanonicalOrigin(run, url, signals, crossOrigin);
  }
}

/** noindex.respected: a public non-indexable page carries noindex and is not in the sitemap. */
function checkNoindexRespected(run: VerifierRun, url: string, res: Fetched, signals: PageSignals) {
  const header = res.headers.get("x-robots-tag");
  if (!noindexIn([...signals.metaRobots, ...(header ? [header] : [])])) {
    run.fail(
      "noindex.respected",
      url,
      "public non-indexable page carries no noindex in meta robots or X-Robots-Tag",
    );
  }
}

async function checkPublicPage(
  run: VerifierRun,
  page: SitePage,
  ledger: FactLedger,
  sitemapUrls: Set<string>,
) {
  const url = run.pageUrl(page.path);
  if (!page.indexable && sitemapUrls.has(url)) {
    run.fail("noindex.respected", url, "public non-indexable page is listed in the sitemap");
  }
  const res = await run.get(url, "manual");
  if (!checkPublic200(run, url, res)) {
    const skipped = page.indexable
      ? [...PUBLIC_PAGE_CHECKS, ...INDEXABLE_PAGE_CHECKS]
      : [...PUBLIC_PAGE_CHECKS, "noindex.respected"];
    for (const id of skipped) run.notRun(id, url, "page did not answer 200 anonymously");
    run.livePages.push({ ...linkedPage(page), title: "", h1: "", anchors: null });
    return;
  }
  const signals = extractPageSignals(res.body);
  const { title, h1, base, anchors } = signals;
  // A page cut off, or with next to no text ("back soon"), does not show what it links to.
  const read =
    !res.cut && signals.visibleText.length >= run.contract.thresholds.min_body_text_chars;
  run.livePages.push({
    ...linkedPage(page),
    title,
    h1,
    base,
    anchors: read ? anchors : null,
  });
  if (page.indexable) run.signatures[url] = createHash("sha256").update(res.body).digest("hex");
  checkLoginWall(run, url, res, signals);
  checkDirectives(run, page, url, res, signals);
  if (page.indexable) await checkIndexablePage(run, url, signals, ledger);
  else checkNoindexRespected(run, url, res, signals);
}

/**
 * A redirect protects a page only when it leads somewhere other than the page
 * itself. "Itself" is judged as a page, not as a string: the same path (with or
 * without a trailing slash, ignoring query and fragment) on any declared host
 * (the origin or an alias), whatever the scheme, is the same page.
 */
function redirectsAway(run: VerifierRun, res: Fetched, url: string): boolean {
  if (res.status < 300 || res.status >= 400) return false;
  const location = res.headers.get("location");
  if (!location) return false;
  let target: URL;
  try {
    target = new URL(location, url);
  } catch {
    return false;
  }
  const page = new URL(url);
  const samePath = normalizedPath(target) === normalizedPath(page);
  return !(samePath && run.declaredHosts.has(target.hostname.toLowerCase()));
}

/**
 * protected.not_listed: a declared private page is not in the sitemap.
 * protected.access_denied (URL mode): an anonymous request answers one of the
 * contract's protected_statuses, or a redirect to a different URL. A 200
 * always fails: noindex is never access protection.
 */
async function checkProtectedPage(run: VerifierRun, page: SitePage, sitemapUrls: Set<string>) {
  const url = run.pageUrl(page.path);
  if (sitemapUrls.has(url)) {
    run.fail("protected.not_listed", url, "private page is listed in the sitemap");
  }
  const res = await run.get(url, "manual");
  if (!res) {
    run.notRun("protected.access_denied", url, run.outcome(url, res));
    return;
  }
  if (run.contract.protected_statuses.includes(res.status)) return;
  if (redirectsAway(run, res, url)) return;
  const header = res.headers.get("x-robots-tag");
  const meta = res.status === 200 ? extractPageSignals(res.body).metaRobots : [];
  const noindex = noindexIn([...meta, ...(header ? [header] : [])]);
  const allowed = run.contract.protected_statuses.join("/");
  const note = noindex ? "; noindex is not access protection" : "";
  run.fail(
    "protected.access_denied",
    url,
    `anonymous request answered ${res.status}, not one of ${allowed} or a redirect away${note}`,
  );
}

// ─── internal links ──────────────────────────────────────────────────────────

const linkedPage = ({ path, indexable }: SitePage) => ({ path, indexable });

/**
 * The link graph of the pages just read. The only extra requests ask whether a
 * link to an undeclared path of the site is dead. A path robots.txt closes to
 * this verifier is not requested, nor is any when robots.txt could not be read.
 */
async function readLinkGraph(run: VerifierRun): Promise<LiveLinkGraph> {
  const site = {
    origin: run.origin.origin,
    hosts: run.declaredHosts,
    pages: run.livePages,
    protectedPaths: run.spec.pages.filter((page) => page.protected).map((page) => page.path),
  };
  const { robots } = run;
  const paths = undeclaredTargets(site)
    .map((target) => target.path)
    .filter((path) => robots !== null && isPathAllowed(robots, USER_AGENT_TOKEN, path))
    .slice(0, MAX_LINK_PROBES);
  const probes = new Map<string, ProbeResult>();
  for (let next = 0; next < paths.length; next += LINK_PROBES_AT_ONCE) {
    await Promise.all(
      paths.slice(next, next + LINK_PROBES_AT_ONCE).map(async (path) => {
        const status = (await run.get(run.pageUrl(path), "manual"))?.status;
        if (status === 404 || status === 410) probes.set(path, status);
        // Too many requests or a server error says nothing about the page.
        else if (status !== undefined && status < 500 && status !== 429) probes.set(path, "alive");
      }),
    );
  }
  return buildLiveLinkGraph(site, probes);
}

// ─── transport (contract 1.2.0 and later) ────────────────────────────────────

/**
 * The contract's transport ids, evaluated by the transport surveillance module
 * and reported under those ids. Runs only when the contract declares them.
 */
async function checkTransport(
  run: VerifierRun,
  deps: VerifierDeps,
): Promise<{ transport: TransportReport | null; advisories: DiscoverabilityAdvisory[] }> {
  const declared = contractTransportChecks(run.contract);
  const thresholds = run.contract.transport;
  if (declared.size === 0 || !thresholds) return { transport: null, advisories: [] };
  const transport = await verifyTransport(run.spec, {
    ...deps.transport,
    fetchImpl: deps.fetchImpl,
    lookup: deps.lookup,
    allowLoopback: deps.allowLoopback,
    now: deps.now,
    warnDays: thresholds.certificate_expiry_warn_days,
    criticalDays: thresholds.certificate_expiry_critical_days,
    hstsMinMaxAgeSeconds: contractHstsMinMaxAge(run.contract) ?? undefined,
  });
  const advisories: DiscoverabilityAdvisory[] = [];
  for (const finding of transport.findings) {
    const check = declared.get(finding.checkId);
    if (!check) continue;
    const { checkId, url, detail, evidence } = finding;
    if (finding.status === "fail") {
      run.findings.push({ checkId, url, status: "fail", detail });
    } else if (finding.status === "not_run" && !check.surveillance) {
      run.findings.push({ checkId, url, status: "not_run", detail });
    } else if (finding.status === "not_run") {
      advisories.push({
        checkId,
        url,
        severity: "warning",
        detail: `surveillance not evaluated this run (history unavailable): ${detail}`,
        ...(evidence ? { evidence } : {}),
      });
    } else {
      advisories.push({
        checkId,
        url,
        severity: finding.status === "warn" ? "warning" : "info",
        detail,
        ...(evidence ? { evidence } : {}),
      });
    }
  }
  return { transport, advisories };
}

// ─── entry point ─────────────────────────────────────────────────────────────

export async function verifyDiscoverability(
  contract: DiscoverabilityContract,
  spec: SiteSpec,
  deps: VerifierDeps = {},
): Promise<DiscoverabilityReport> {
  const unmapped = unmappedChecks(contract);
  if (unmapped.length > 0) throw new DiscoverabilityContractUnmappedCheckError(undefined, unmapped);
  const run = new VerifierRun(contract, spec, deps);
  await checkRobots(run);
  const locs = await checkSitemaps(run);
  if (locs) checkExactIndexableSet(run, locs);
  const sitemapUrls = new Set((locs ?? []).map(canonicalHref));
  const ledger: FactLedger = new Map();
  for (const page of spec.pages.filter((p) => !p.protected)) {
    await checkPublicPage(run, page, ledger, sitemapUrls);
  }
  checkFactConsistency(run, ledger);
  for (const page of spec.pages.filter((p) => p.protected)) {
    await checkProtectedPage(run, page, sitemapUrls);
  }
  const linkGraph = await readLinkGraph(run);
  const { transport, advisories } = await checkTransport(run, deps);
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
    pageSignatures: run.signatures,
    findings: run.findings,
    advisories,
    transport,
    linkGraph,
    status: run.findings.length === 0 ? "pass" : "fail",
  };
}
