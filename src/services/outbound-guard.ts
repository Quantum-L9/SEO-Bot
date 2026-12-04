/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Outbound request guard (campaign 10, lane 2; server-side request forgery).
 *
 * Every discoverability verifier and search-submission request goes through
 * `guardedFetch`. The address predicates port the semantics of Website-Bot
 * `src/ingestion/UrlPolicy.ts` (isForbiddenIpv4 / isForbiddenIpv6 /
 * isForbiddenHostname); this module adds what a fetching caller needs on top:
 *
 * - https only (http only for loopback, and loopback only when a test allows it);
 * - the destination host must be in the caller's explicit allow-list;
 * - the hostname is resolved and the request is refused if ANY resolved address
 *   is forbidden (loopback, RFC 1918, link-local incl. 169.254.169.254, CGNAT,
 *   multicast/reserved, IPv6 loopback/unspecified/ULA/link-local, IPv4-mapped);
 * - redirects are never followed by fetch itself (`redirect: "manual"`); when a
 *   caller asks to follow, each hop is re-validated, at most 5 hops.
 *
 * Residual risk, recorded rather than hidden: the address check and the
 * connection resolve DNS separately, so a rebinding resolver could answer
 * differently in between. Pinning the connection to the checked address needs
 * a custom dispatcher, which SEO-Bot does not have today.
 */

import { lookup as dnsLookup } from "node:dns/promises";

export const MAX_REDIRECT_HOPS = 5;

export class OutboundBlockedError extends Error {
  readonly code = "OUTBOUND_BLOCKED";

  constructor(
    readonly url: string,
    readonly reason: string,
  ) {
    super(`outbound request to ${url} blocked: ${reason}`);
    this.name = "OutboundBlockedError";
  }
}

export type HostLookup = (hostname: string) => Promise<Array<{ address: string }>>;

export interface OutboundPolicy {
  /** Lower-case hostnames this caller may reach. Nothing else is fetched. */
  allowedHosts: ReadonlySet<string>;
  fetchImpl?: typeof fetch;
  lookup?: HostLookup;
  /** Tests only: permit loopback destinations (and http to them). */
  allowLoopback?: boolean;
}

const FORBIDDEN_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);

function ipv4Octets(value: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return null;
  const octets = match.slice(1, 5).map(Number);
  return octets.some((o) => o > 255) ? null : octets;
}

/** Loopback, private (RFC 1918), link-local + metadata, CGNAT, "this" network, multicast/reserved. */
export function isForbiddenIpv4(value: string): boolean {
  const octets = ipv4Octets(value);
  if (!octets) return false;
  const [a = 0, b = 0] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return a === 100 && b >= 64 && b <= 127;
}

/** IPv6 loopback, unspecified, unique-local (fc00::/7), link-local, and IPv4-mapped forbidden v4. */
export function isForbiddenIpv6(value: string): boolean {
  const raw = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  if (!raw.includes(":")) return false;
  const lower = raw.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fe80") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
  const mapped = /::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(lower);
  return mapped?.[1] ? isForbiddenIpv4(mapped[1]) : false;
}

export function isForbiddenAddress(address: string): boolean {
  return isForbiddenIpv4(address) || isForbiddenIpv6(address);
}

export function isForbiddenHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (FORBIDDEN_HOSTNAMES.has(host)) return true;
  return host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal");
}

function isLoopback(address: string): boolean {
  const raw = address.replace(/^\[|\]$/g, "");
  return raw === "::1" || ipv4Octets(raw)?.[0] === 127;
}

const defaultLookup: HostLookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

function checkScheme(url: URL, policy: OutboundPolicy, raw: string) {
  if (url.protocol === "https:") return;
  const loopbackHttp = url.protocol === "http:" && policy.allowLoopback && isLoopback(url.hostname);
  if (!loopbackHttp) throw new OutboundBlockedError(raw, `protocol ${url.protocol} is not https`);
}

function checkAddress(address: string, policy: OutboundPolicy, raw: string) {
  if (policy.allowLoopback && isLoopback(address)) return;
  if (isForbiddenAddress(address)) {
    throw new OutboundBlockedError(raw, `destination address ${address} is forbidden`);
  }
}

/** Validates one hop: scheme, allow-list, hostname, and every resolved address. */
export async function assertOutboundAllowed(raw: string, policy: OutboundPolicy): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundBlockedError(raw, "not an absolute URL");
  }
  checkScheme(url, policy, raw);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!policy.allowedHosts.has(host)) {
    throw new OutboundBlockedError(raw, `host ${host} is not an allowed destination`);
  }
  const literal = host.replace(/^\[|\]$/g, "");
  if (ipv4Octets(literal) || literal.includes(":")) {
    checkAddress(literal, policy, raw);
    return url;
  }
  if (isForbiddenHostname(host))
    throw new OutboundBlockedError(raw, `hostname ${host} is forbidden`);
  let addresses: Array<{ address: string }>;
  try {
    addresses = await (policy.lookup ?? defaultLookup)(host);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new OutboundBlockedError(raw, `could not resolve ${host}: ${reason}`);
  }
  if (addresses.length === 0) throw new OutboundBlockedError(raw, `${host} resolved to no address`);
  for (const { address } of addresses) checkAddress(address, policy, raw);
  return url;
}

export interface GuardedRequestInit extends Omit<RequestInit, "redirect"> {
  /** "follow" re-validates and follows up to MAX_REDIRECT_HOPS; "manual" returns the 3xx. */
  redirect?: "follow" | "manual";
}

const isRedirect = (status: number) => status >= 300 && status < 400;

/**
 * Fetches through the guard. Throws OutboundBlockedError when any hop is
 * refused or the hop limit is exceeded; the response is otherwise returned
 * as-is. Fetch never follows a redirect on its own.
 */
export async function guardedFetch(
  raw: string,
  init: GuardedRequestInit,
  policy: OutboundPolicy,
): Promise<Response> {
  const fetchImpl = policy.fetchImpl ?? fetch;
  const follow = init.redirect === "follow";
  let current = raw;
  for (let hop = 0; ; hop++) {
    await assertOutboundAllowed(current, policy);
    const response = await fetchImpl(current, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (!follow || !isRedirect(response.status) || !location) return response;
    if (hop >= MAX_REDIRECT_HOPS) {
      throw new OutboundBlockedError(raw, `more than ${MAX_REDIRECT_HOPS} redirects`);
    }
    try {
      current = new URL(location, current).href;
    } catch {
      throw new OutboundBlockedError(raw, `redirect to an invalid location: ${location}`);
    }
  }
}

/** Lower-cases and strips a trailing dot, for allow-list construction. */
export function hostSet(hosts: Iterable<string>): Set<string> {
  return new Set([...hosts].map((h) => h.toLowerCase().replace(/\.$/, "")));
}
