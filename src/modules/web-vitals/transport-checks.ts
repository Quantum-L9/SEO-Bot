/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Transport-security surveillance of the live production origin (campaign 10,
 * F-012). Runs inside the post-deploy discoverability job, behind the same
 * per-client `capabilities.verify` switch; it is not a new framework.
 *
 *   (a) certificate validates (system trust store, hostname, not expired)
 *   (b) expiry window: warning under DISCOVERABILITY_CERT_WARN_DAYS, critical
 *       at DISCOVERABILITY_CERT_CRITICAL_DAYS or less
 *   (c) issuer or certificate change since the last recorded run (info)
 *   (d) http:// on the canonical host and every alias → 301/308 to https canonical
 *   (e) the non-canonical apex/www host → 301/308 to the canonical host
 *   (f) no http: subresources on https pages
 *   (g) HSTS recorded present or absent (absence is info), or required with a
 *       minimum max-age when the caller sets one (shared contract 1.3.0)
 *
 * Every HTTP request is validated by `outbound-guard.ts` (allow-list, DNS,
 * address checks) with manual redirects; each hop is re-validated. A plain
 * http:// probe is validated as its https:// twin on the same host, so the
 * guard's destination checks apply unchanged. The certificate verdict comes
 * from a Node TLS socket with SNI and verification on; a second socket with
 * verification off only captures evidence when the verdict failed, and never
 * changes the result. Nothing here throws for an unreachable origin: every
 * check that cannot be evaluated is a `not_run` finding, never a pass.
 */

import type { LookupFunction } from "node:net";
import { connect, type PeerCertificate } from "node:tls";
import {
  assertOutboundAllowed,
  guardedFetch,
  type HostLookup,
  hostSet,
  isForbiddenAddress,
  OutboundBlockedError,
  type OutboundPolicy,
} from "../../services/outbound-guard.js";
import type { SiteSpec } from "./discoverability-site-spec.js";
import { attr, byAttr, byTag, parseHtml, text } from "./markup.js";

/**
 * The one place transport check ids are named. Website-Bot's shared check
 * contract carries the same ids since 1.2.0.
 */
export const TRANSPORT_CHECK_IDS = {
  certificateValid: "transport.certificate_valid",
  certificateExpiry: "transport.certificate_expiry",
  certificateChanged: "transport.certificate_changed",
  httpsEnforced: "transport.https_enforced",
  canonicalHostRedirect: "transport.canonical_host_redirect",
  noMixedContent: "transport.no_mixed_content",
  hsts: "transport.hsts",
} as const;

export type TransportCheckId = (typeof TRANSPORT_CHECK_IDS)[keyof typeof TRANSPORT_CHECK_IDS];
export type TransportSeverity = "critical" | "warning" | "info";

export interface TransportFinding {
  checkId: TransportCheckId;
  url: string;
  /** `fail` and `not_run` are critical; `warn` and `info` never fail the run. */
  status: "fail" | "not_run" | "warn" | "info";
  severity: TransportSeverity;
  detail: string;
  evidence?: Record<string, unknown>;
}

export interface CertificateObservation {
  host: string;
  fingerprint256: string;
  issuer: string;
  subject: string;
  validTo: string;
}

export interface TransportReport {
  origin: string;
  checkedAt: string;
  /** Verified certificates, one per host whose verdict passed. */
  certificates: CertificateObservation[];
  hsts: { present: boolean; value?: string } | null;
  findings: TransportFinding[];
  /** `fail` when any finding is critical; warnings and info alone are a pass. */
  status: "pass" | "fail";
  severity: TransportSeverity | null;
}

/** The last verified certificate per host, kept between runs for check (c). */
export interface TransportStateStore {
  lastCertificates(clientId: string): Promise<CertificateObservation[] | null>;
  recordCertificates(
    clientId: string,
    certificates: CertificateObservation[],
    checkedAt: string,
  ): Promise<void>;
}

export interface TransportDeps {
  fetchImpl?: typeof fetch;
  lookup?: HostLookup;
  /** Tests only: permit loopback destinations. */
  allowLoopback?: boolean;
  /** Tests only: the TLS port; production is always 443. */
  tlsPort?: number;
  /** Tests only: CA certificates to trust instead of the system store. */
  trustedCa?: string[];
  now?: () => Date;
  warnDays?: number;
  criticalDays?: number;
  /**
   * The shortest HSTS max-age that passes, in seconds. Set: an absent header,
   * one without a valid max-age, or a shorter one fails. Unset: record-only.
   */
  hstsMinMaxAgeSeconds?: number;
  clientId?: string;
  stateStore?: TransportStateStore;
  timeoutMs?: number;
}

export const DEFAULT_CERT_WARN_DAYS = 21;
export const DEFAULT_CERT_CRITICAL_DAYS = 7;
/** Spec (d): at most two redirect hops from http:// to the https canonical URL. */
export const MAX_ENFORCEMENT_HOPS = 2;

const USER_AGENT = "L9-SEO-Bot-Discoverability/1.0 (+read-only verifier)";
const DAY_MS = 86_400_000;
const PERMANENT = new Set([301, 308]);
const MAX_BODY_CHARS = 2_000_000;
const MAX_LISTED = 10;

const SEVERITY_RANK: Record<TransportSeverity, number> = { info: 0, warning: 1, critical: 2 };

interface Probe {
  status: number;
  location: string | null;
  headers: Headers;
  body: string;
}

/**
 * The apex/www twin of the canonical host, or null when there is none. A
 * `www.` host's twin is its apex. Otherwise the www twin exists only for a
 * two-label apex (`site.example`) or when the client declares it as an alias:
 * a sub-domain canonical (`shop.site.example`) has no invented
 * `www.shop.site.example`, and without a public-suffix list an apex under a
 * multi-label suffix is covered only through its declared alias.
 */
export function apexWwwTwin(canonicalHost: string, aliases: readonly string[]): string | null {
  if (canonicalHost.startsWith("www.")) return canonicalHost.slice(4);
  const www = `www.${canonicalHost}`;
  if (aliases.includes(www)) return www;
  return canonicalHost.split(".").length === 2 ? www : null;
}

class TransportRun {
  readonly findings: TransportFinding[] = [];
  readonly certificates: CertificateObservation[] = [];
  readonly origin: URL;
  readonly canonicalHost: string;
  readonly aliases: string[];
  /** www ↔ apex twin of the canonical host, when one exists (see apexWwwTwin). */
  readonly counterpartHost: string | null;
  readonly policy: OutboundPolicy;
  readonly timeoutMs: number;
  hsts: TransportReport["hsts"] = null;
  /** Last-seen certificates read for check (c); null when the store could not be read. */
  previousCertificates: CertificateObservation[] | null = null;

  constructor(
    readonly spec: SiteSpec,
    readonly deps: TransportDeps,
  ) {
    this.origin = new URL(spec.origin);
    this.canonicalHost = this.origin.hostname.toLowerCase();
    this.aliases = [...hostSet(spec.aliases)].filter((h) => h !== this.canonicalHost);
    this.counterpartHost = apexWwwTwin(this.canonicalHost, this.aliases);
    const twin = this.counterpartHost ? [this.counterpartHost] : [];
    this.policy = {
      allowedHosts: hostSet([this.canonicalHost, ...this.aliases, ...twin]),
      fetchImpl: deps.fetchImpl,
      lookup: deps.lookup,
      allowLoopback: deps.allowLoopback,
    };
    this.timeoutMs = deps.timeoutMs ?? 15_000;
  }

  add(finding: TransportFinding) {
    this.findings.push(finding);
  }

  fail(checkId: TransportCheckId, url: string, detail: string, evidence?: Record<string, unknown>) {
    this.add({ checkId, url, status: "fail", severity: "critical", detail, evidence });
  }

  notRun(checkId: TransportCheckId, url: string, detail: string) {
    this.add({ checkId, url, status: "not_run", severity: "critical", detail });
  }

  now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  /** One request, no redirect followed. http:// is validated as its https:// twin. */
  async probe(url: string): Promise<Probe | string> {
    const init = {
      redirect: "manual" as const,
      credentials: "omit" as const,
      headers: { "user-agent": USER_AGENT, accept: "text/html,*/*" },
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    try {
      const parsed = new URL(url);
      let response: Response;
      if (parsed.protocol === "http:") {
        const twin = new URL(parsed.href);
        twin.protocol = "https:";
        await assertOutboundAllowed(twin.href, this.policy);
        response = await (this.policy.fetchImpl ?? fetch)(parsed.href, init);
      } else {
        response = await guardedFetch(parsed.href, init, this.policy);
      }
      const body = (await response.text()).slice(0, MAX_BODY_CHARS);
      return {
        status: response.status,
        location: response.headers.get("location"),
        headers: response.headers,
        body,
      };
    } catch (error) {
      if (error instanceof OutboundBlockedError) return error.message;
      const message = error instanceof Error ? error.message : String(error);
      return `no response (${message})`;
    }
  }
}

// ─── (a)(b)(c) certificates ─────────────────────────────────────────────────

type TlsResult =
  | { ok: true; certificate: PeerCertificate }
  | { ok: false; code: string; message: string; certificate?: PeerCertificate };

/** Resolve through the run's lookup and refuse forbidden addresses, as the guard does. */
function guardedLookup(run: TransportRun): LookupFunction {
  const resolve = run.deps.lookup;
  type Callback = (
    error: Error | null,
    address?: string | Array<{ address: string; family: number }>,
    family?: number,
  ) => void;
  return ((hostname: string, options: { all?: boolean }, callback: Callback) => {
    const pending = resolve
      ? resolve(hostname)
      : import("node:dns/promises").then((dns) =>
          dns.lookup(hostname, { all: true, verbatim: true }),
        );
    pending.then(
      (addresses) => {
        const first = addresses.find(({ address }) => {
          const loopback = address === "::1" || address.startsWith("127.");
          if (loopback) return run.deps.allowLoopback === true;
          return !isForbiddenAddress(address);
        });
        if (!first) {
          callback(new Error(`no permitted address for ${hostname}`));
          return;
        }
        const family = first.address.includes(":") ? 6 : 4;
        if (options?.all) callback(null, [{ address: first.address, family }]);
        else callback(null, first.address, family);
      },
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
    );
  }) as LookupFunction;
}

function tlsHandshake(run: TransportRun, host: string, verify: boolean): Promise<TlsResult> {
  return new Promise((resolve) => {
    const socket = connect({
      host,
      port: run.deps.tlsPort ?? 443,
      servername: host,
      rejectUnauthorized: verify,
      ...(run.deps.trustedCa ? { ca: run.deps.trustedCa } : {}),
      lookup: guardedLookup(run),
      timeout: run.timeoutMs,
    });
    const done = (result: TlsResult) => {
      socket.destroy();
      resolve(result);
    };
    socket.once("secureConnect", () => {
      const certificate = socket.getPeerCertificate();
      if (verify || socket.authorized) done({ ok: true, certificate });
      else
        done({
          ok: false,
          code: String(socket.authorizationError ?? "UNAUTHORIZED"),
          message: String(socket.authorizationError ?? "certificate not authorized"),
          certificate,
        });
    });
    socket.once("timeout", () =>
      done({ ok: false, code: "ETIMEDOUT", message: "TLS handshake timed out" }),
    );
    socket.once("error", (error: NodeJS.ErrnoException) =>
      done({ ok: false, code: error.code ?? "ERR_TLS", message: error.message }),
    );
  });
}

function distinguishedName(name: PeerCertificate["issuer"] | undefined): string {
  if (!name) return "";
  return Object.entries(name)
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join("+") : value}`)
    .join(", ");
}

function observe(host: string, certificate: PeerCertificate): CertificateObservation {
  return {
    host,
    fingerprint256: certificate.fingerprint256,
    issuer: distinguishedName(certificate.issuer),
    subject: distinguishedName(certificate.subject),
    validTo: new Date(certificate.valid_to).toISOString(),
  };
}

async function checkCertificate(run: TransportRun, host: string): Promise<void> {
  const url = `https://${host}/`;
  try {
    await assertOutboundAllowed(url, run.policy);
  } catch (error) {
    run.notRun(
      TRANSPORT_CHECK_IDS.certificateValid,
      url,
      error instanceof Error ? error.message : String(error),
    );
    return;
  }
  const verdict = await tlsHandshake(run, host, true);
  if (!verdict.ok) {
    // Evidence only: the verdict above already failed and nothing here can pass it.
    const inspected = await tlsHandshake(run, host, false);
    const evidence =
      inspected.certificate && Object.keys(inspected.certificate).length > 0
        ? { ...observe(host, inspected.certificate), code: verdict.code }
        : { code: verdict.code };
    run.fail(
      TRANSPORT_CHECK_IDS.certificateValid,
      url,
      `certificate rejected for ${host}: ${verdict.code} (${verdict.message})`,
      evidence,
    );
    return;
  }
  const observation = observe(host, verdict.certificate);
  run.certificates.push(observation);
  checkExpiry(run, url, observation);
}

function checkExpiry(run: TransportRun, url: string, cert: CertificateObservation) {
  const warnDays = run.deps.warnDays ?? DEFAULT_CERT_WARN_DAYS;
  const criticalDays = run.deps.criticalDays ?? DEFAULT_CERT_CRITICAL_DAYS;
  const daysLeft = (Date.parse(cert.validTo) - run.now().getTime()) / DAY_MS;
  // Critical first: a critical window at or beyond the warning window still fires.
  const critical = daysLeft <= criticalDays;
  if (!critical && daysLeft >= warnDays) return;
  run.add({
    checkId: TRANSPORT_CHECK_IDS.certificateExpiry,
    url,
    status: critical ? "fail" : "warn",
    severity: critical ? "critical" : "warning",
    detail: `certificate for ${cert.host} expires ${cert.validTo} (${Math.floor(daysLeft)} day(s) left)`,
    evidence: { validTo: cert.validTo, daysLeft: Math.floor(daysLeft), warnDays, criticalDays },
  });
}

async function checkCertificateChange(run: TransportRun): Promise<void> {
  const { stateStore, clientId } = run.deps;
  if (!stateStore || !clientId) return;
  let previous: CertificateObservation[] | null;
  try {
    previous = await stateStore.lastCertificates(clientId);
    run.previousCertificates = previous ?? [];
  } catch (error) {
    run.notRun(
      TRANSPORT_CHECK_IDS.certificateChanged,
      run.origin.origin,
      `last-seen certificates unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  const before = new Map((previous ?? []).map((cert) => [cert.host, cert]));
  for (const cert of run.certificates) {
    const old = before.get(cert.host);
    if (!old || old.fingerprint256 === cert.fingerprint256) continue;
    const issuerChanged = old.issuer !== cert.issuer;
    run.add({
      checkId: TRANSPORT_CHECK_IDS.certificateChanged,
      url: `https://${cert.host}/`,
      status: "info",
      severity: "info",
      detail: issuerChanged
        ? `certificate issuer for ${cert.host} changed from "${old.issuer}" to "${cert.issuer}"`
        : `certificate for ${cert.host} was replaced (same issuer)`,
      evidence: {
        old: { fingerprint256: old.fingerprint256, issuer: old.issuer, validTo: old.validTo },
        new: { fingerprint256: cert.fingerprint256, issuer: cert.issuer, validTo: cert.validTo },
      },
    });
  }
}

// ─── (d)(e) redirects ───────────────────────────────────────────────────────

type ChainResult = { ok: true; hops: string[] } | { ok: false; detail: string; hops: string[] };

/** One hop: the permanent redirect target of `current`, or why there is none. */
async function nextHop(
  run: TransportRun,
  current: string,
): Promise<{ next: string; status: number } | { error: string }> {
  const res = await run.probe(current);
  if (typeof res === "string") return { error: `${current}: ${res}` };
  const redirected = res.status >= 300 && res.status < 400 && res.location;
  if (!redirected) return { error: `${current} answered HTTP ${res.status}, not a redirect` };
  if (!PERMANENT.has(res.status)) {
    return { error: `${current} answered HTTP ${res.status}, not 301 or 308` };
  }
  try {
    return { next: new URL(res.location ?? "", current).href, status: res.status };
  } catch {
    return { error: `${current} redirects to an invalid location` };
  }
}

/** Follow manual redirects from `start` until `target`, requiring 301/308 and at most MAX hops. */
async function followTo(run: TransportRun, start: string, target: string): Promise<ChainResult> {
  const visited = new Set([start]);
  const hops: string[] = [];
  let current = start;
  while (current !== target) {
    const hop = await nextHop(run, current);
    if ("error" in hop) return { ok: false, detail: hop.error, hops };
    hops.push(`${hop.status} ${hop.next}`);
    if (visited.has(hop.next)) return { ok: false, detail: `redirect loop at ${hop.next}`, hops };
    if (hops.length > MAX_ENFORCEMENT_HOPS) {
      return { ok: false, detail: `more than ${MAX_ENFORCEMENT_HOPS} hops`, hops };
    }
    visited.add(hop.next);
    current = hop.next;
  }
  return { ok: true, hops };
}

async function checkHttpsEnforced(run: TransportRun, host: string): Promise<void> {
  const start = `http://${host}/`;
  const target = `https://${run.canonicalHost}/`;
  const chain = await followTo(run, start, target);
  if (!chain.ok) {
    run.fail(
      TRANSPORT_CHECK_IDS.httpsEnforced,
      start,
      `http:// is not redirected to ${target}: ${chain.detail}`,
      { hops: chain.hops },
    );
  }
}

async function checkCanonicalHostRedirect(run: TransportRun): Promise<void> {
  if (!run.counterpartHost) return;
  const start = `https://${run.counterpartHost}/`;
  const target = `https://${run.canonicalHost}/`;
  const chain = await followTo(run, start, target);
  if (!chain.ok) {
    run.fail(
      TRANSPORT_CHECK_IDS.canonicalHostRedirect,
      start,
      `${run.counterpartHost} does not redirect to ${run.canonicalHost}: ${chain.detail}`,
      { hops: chain.hops },
    );
  }
}

// ─── (f) mixed content, (g) HSTS ────────────────────────────────────────────

const isInsecure = (value: string | undefined) => /^\s*http:/i.test(value ?? "");

function unquote(value: string): string {
  const quote = value[0];
  const quoted = (quote === "'" || quote === '"') && value.length > 1 && value.endsWith(quote);
  return (quoted ? value.slice(1, -1) : value).trim();
}

/** Every url(...) argument in a CSS string, unquoted. A linear scan, no backtracking regex. */
export function cssUrls(css: string): string[] {
  const urls: string[] = [];
  const lower = css.toLowerCase();
  let from = 0;
  for (;;) {
    const open = lower.indexOf("url(", from);
    if (open < 0) return urls;
    const close = css.indexOf(")", open + 4);
    if (close < 0) return urls;
    const value = unquote(css.slice(open + 4, close).trim());
    if (value) urls.push(value);
    from = close + 1;
  }
}

function srcsetUrls(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim().split(/\s+/)[0] ?? "")
    .filter(Boolean);
}

/** http: subresources of one HTML document: src, stylesheet/icon href, srcset, inline CSS url(). */
export function insecureSubresources(html: string): string[] {
  const doc = parseHtml(html);
  const found: string[] = [];
  for (const el of byAttr(doc, "src")) {
    const src = attr(el, "src");
    if (isInsecure(src)) found.push(String(src).trim());
  }
  for (const el of byTag(doc, "link")) {
    // Any icon the browser fetches: icon, shortcut icon, apple-touch-icon(-precomposed), mask-icon.
    const rel = (attr(el, "rel") ?? "").toLowerCase().split(/\s+/);
    const fetched = rel.some((token) => token === "stylesheet" || token.includes("icon"));
    const href = attr(el, "href");
    if (fetched && isInsecure(href)) {
      found.push(String(href).trim());
    }
  }
  for (const el of byAttr(doc, "srcset", "imagesrcset")) {
    for (const name of ["srcset", "imagesrcset"]) {
      found.push(...srcsetUrls(attr(el, name)).filter((u) => isInsecure(u)));
    }
  }
  const styles = [
    ...byAttr(doc, "style").map((el) => attr(el, "style") ?? ""),
    ...byTag(doc, "style").map((el) => text(el)),
  ];
  for (const css of styles) found.push(...cssUrls(css).filter((u) => isInsecure(u)));
  return [...new Set(found)];
}

async function checkPages(run: TransportRun): Promise<void> {
  const pages = run.spec.pages.filter((p) => !p.protected);
  for (const page of pages) {
    const url = new URL(page.path, run.origin).href;
    const res = await run.probe(url);
    if (typeof res === "string") {
      run.notRun(TRANSPORT_CHECK_IDS.noMixedContent, url, res);
      continue;
    }
    if (res.status !== 200) continue;
    const insecure = insecureSubresources(res.body);
    if (insecure.length > 0) {
      run.fail(
        TRANSPORT_CHECK_IDS.noMixedContent,
        url,
        `${insecure.length} http: subresource(s): ${insecure.slice(0, MAX_LISTED).join(", ")}`,
        { subresources: insecure },
      );
    }
  }
}

const HSTS_DIRECTIVE = /^([\w!#$%&'*+.^`|~-]+)(?:\s*=\s*(?:"([^"]*)"|([\w!#$%&'*+.^`|~-]+)))?$/;

/**
 * The max-age of a Strict-Transport-Security value, or null when the value
 * breaks the RFC 6797 §6.1 grammar: directives separated by semicolons, each `name` or `name=value` with
 * a token or quoted-string value, none repeated, max-age all digits. The same
 * reading as Website-Bot's validator, so both sides give one verdict. Two header
 * lines arrive joined with a comma and are refused too, although a browser
 * processes the first (§8.1).
 */
export function hstsMaxAge(value: string): number | null {
  const directives = new Map<string, string | undefined>();
  for (const part of value.split(";").map((item) => item.trim())) {
    if (!part) continue;
    const match = HSTS_DIRECTIVE.exec(part);
    const name = match?.[1]?.toLowerCase();
    if (!match || !name || directives.has(name)) return null;
    directives.set(name, match[2] ?? match[3]);
  }
  const maxAge = directives.get("max-age");
  return maxAge !== undefined && /^\d+$/.test(maxAge) ? Number(maxAge) : null;
}

/** Why `value` misses the required max-age, or null when it meets it. */
function hstsDefect(value: string | null, minMaxAge: number): string | null {
  if (!value) return "HSTS absent: no Strict-Transport-Security header";
  const seconds = hstsMaxAge(value);
  if (seconds === null) {
    return `Strict-Transport-Security has no single valid max-age: ${value}`;
  }
  if (seconds >= minMaxAge) return null;
  return `Strict-Transport-Security max-age ${seconds} is below ${minMaxAge}: ${value}`;
}

/**
 * HSTS on the canonical origin root, probed on its own so it is recorded
 * whatever pages the spec declares. With `hstsMinMaxAgeSeconds` it is required
 * and a defect fails; without it, absence is an informational finding.
 */
async function checkHsts(run: TransportRun): Promise<void> {
  const url = `${run.origin.origin}/`;
  const res = await run.probe(url);
  if (typeof res === "string") {
    run.notRun(TRANSPORT_CHECK_IDS.hsts, url, res);
    return;
  }
  const value = res.headers.get("strict-transport-security");
  run.hsts = value ? { present: true, value } : { present: false };
  const minMaxAge = run.deps.hstsMinMaxAgeSeconds;
  if (minMaxAge !== undefined) {
    const defect = hstsDefect(value, minMaxAge);
    if (defect) run.fail(TRANSPORT_CHECK_IDS.hsts, url, defect, { ...run.hsts, minMaxAge });
    return;
  }
  if (value) return;
  run.add({
    checkId: TRANSPORT_CHECK_IDS.hsts,
    url,
    status: "info",
    severity: "info",
    detail: "HSTS absent: no Strict-Transport-Security header",
    evidence: run.hsts,
  });
}

// ─── entry point ────────────────────────────────────────────────────────────

export async function verifyTransport(
  spec: SiteSpec,
  deps: TransportDeps = {},
): Promise<TransportReport> {
  const run = new TransportRun(spec, deps);
  for (const host of [run.canonicalHost, ...run.aliases]) await checkCertificate(run, host);
  await checkCertificateChange(run);
  for (const host of [run.canonicalHost, ...run.aliases]) await checkHttpsEnforced(run, host);
  await checkCanonicalHostRedirect(run);
  await checkHsts(run);
  await checkPages(run);

  const checkedAt = run.now().toISOString();
  // Only after a successful read: the record is the previous state with this
  // run's verified hosts replaced, so a host that failed today keeps its
  // last-seen certificate for the next comparison.
  if (deps.stateStore && deps.clientId && run.previousCertificates && run.certificates.length > 0) {
    const observed = new Set(run.certificates.map((cert) => cert.host));
    const merged = [
      ...run.previousCertificates.filter((cert) => !observed.has(cert.host)),
      ...run.certificates,
    ];
    try {
      await deps.stateStore.recordCertificates(deps.clientId, merged, checkedAt);
    } catch (error) {
      run.notRun(
        TRANSPORT_CHECK_IDS.certificateChanged,
        run.origin.origin,
        `could not record certificates: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const severity = run.findings.reduce<TransportSeverity | null>(
    (worst, f) => (worst && SEVERITY_RANK[worst] >= SEVERITY_RANK[f.severity] ? worst : f.severity),
    null,
  );
  return {
    origin: run.origin.origin,
    checkedAt,
    certificates: run.certificates,
    hsts: run.hsts,
    findings: run.findings,
    status: run.findings.some((f) => f.severity === "critical") ? "fail" : "pass",
    severity,
  };
}
