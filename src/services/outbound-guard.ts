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

/** Hextet values of a dotted IPv4 tail, or null. */
function ipv4Hextets(dotted: string): number[] | null {
  const octets = ipv4Octets(dotted);
  if (!octets) return null;
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  return [(a << 8) | b, (c << 8) | d];
}

function parseHextets(part: string): number[] | null {
  if (part === "") return [];
  const out: number[] = [];
  const groups = part.split(":");
  for (const [i, group] of groups.entries()) {
    const dotted = i === groups.length - 1 && group.includes(".") ? ipv4Hextets(group) : null;
    if (dotted) {
      out.push(...dotted);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    out.push(Number.parseInt(group, 16));
  }
  return out;
}

/** Parses any textual IPv6 form (compressed, hex or dotted IPv4 tail, zone id) to 8 hextets. */
export function parseIpv6(value: string): number[] | null {
  const raw = (value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value)
    .split("%")[0]
    ?.toLowerCase();
  if (!raw?.includes(":")) return null;
  const halves = raw.split("::");
  if (halves.length > 2) return null;
  const head = parseHextets(halves[0] ?? "");
  const tail = halves.length === 2 ? parseHextets(halves[1] ?? "") : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function embeddedIpv4(h: number[]): string {
  const [x = 0, y = 0] = h.slice(6);
  return `${x >> 8}.${x & 0xff}.${y >> 8}.${y & 0xff}`;
}

/**
 * IPv6 unspecified, loopback, unique-local fc00::/7, link-local fe80::/10,
 * site-local fec0::/10, multicast ff00::/8, and any forbidden IPv4 embedded as
 * IPv4-mapped (::ffff:0:0/96, dotted or hex), IPv4-compatible (::/96) or
 * NAT64 (64:ff9b::/96). Judged on the parsed address, not on its spelling.
 */
export function isForbiddenIpv6(value: string): boolean {
  const h = parseIpv6(value);
  if (!h) return false;
  const first = h[0] ?? 0;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true; // fe80::/10, fec0::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast
  const prefixZero = h.slice(0, 5).every((x) => x === 0);
  if (prefixZero && h[5] === 0xffff) return isForbiddenIpv4(embeddedIpv4(h)); // ::ffff:a.b.c.d
  // ::/96 holds ::, ::1 and the deprecated IPv4-compatible block; none is a public host.
  if (prefixZero && h[5] === 0) return true;
  if (first === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) {
    return isForbiddenIpv4(embeddedIpv4(h));
  }
  return false;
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
