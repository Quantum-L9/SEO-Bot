/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Whether another site's page links to the client, read from that page.
 *
 * This is the only thing that may say a backlink exists. A drafted mail, a prospect's
 * status, a provider's index and a better rank all say something else.
 *
 *   live          a link to the client's page was on the page
 *   wrong_target  the page links to the client, and not to the page it was meant for
 *   missing       the page was read and has no link to the client
 *   lost          it had one, and two checks in a row did not find it
 *   unverifiable  the page could not be read, or may not be: nothing is known
 *
 * One request per check through the outbound guard, to the page's own site only, and
 * not at all when its robots.txt says no. The page is not rendered: a link that a script
 * adds is not seen, so `missing` is what the HTML says and not proof of absence.
 */

import { normalizePageKey } from "../../intelligence/types.js";
import { bareHost } from "../../services/client-host.js";
import { guardedFetch, type OutboundPolicy } from "../../services/outbound-guard.js";
import { isPathAllowed, parseRobots } from "../web-vitals/discoverability-parse.js";
import { attr, byTag, parseHtml, text } from "../web-vitals/markup.js";
import { strangersText } from "./prospect-qualification.js";

export type LinkState = "live" | "wrong_target" | "missing" | "lost" | "unverifiable";

/** `link_prospects.link_evidence`: what the last check that read the page saw. */
export interface LinkEvidence {
  readonly page: string;
  readonly checked_at: string;
  /** Where the link leads, without query or fragment. */
  readonly href?: string;
  readonly anchor?: string;
  /** `rel` values that say how the link was given. */
  readonly rel?: readonly ("nofollow" | "sponsored" | "ugc")[];
  /** The page tells search engines not to index it. */
  readonly noindex?: boolean;
  readonly reason?: string;
  /** Checks in a row that read the page and did not find the link. */
  readonly misses?: number;
}

export interface LinkReading {
  readonly state: Exclude<LinkState, "lost">;
  readonly evidence: LinkEvidence;
}

/** Generic on purpose: it names the software and neither the client nor the operator. */
const USER_AGENT = "l9-seo-bot-link-check/1.0";
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 2_000_000;
const MAX_ROBOTS_BYTES = 500_000;
const REL = ["nofollow", "sponsored", "ugc"] as const;

/** The body as text, or null when it is longer than `max`. Read no further than that. */
async function bodyWithin(response: Response, max: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The best link to the client on a page: to the wanted page before any other. */
function findLink(
  html: string,
  pageUrl: string,
  clientHosts: readonly string[],
  target: string | null,
) {
  const document = parseHtml(html);
  const wanted = normalizePageKey(target);
  const baseHref = byTag(document, "base")
    .map((el) => attr(el, "href"))
    .find((href) => href !== undefined);
  let base = pageUrl;
  try {
    if (baseHref) base = new URL(baseHref, pageUrl).href;
  } catch {
    // A page may hold any text there; links then start from its own address.
  }
  const noindex = byTag(document, "meta").some(
    (el) =>
      ["robots", "googlebot"].includes((attr(el, "name") ?? "").toLowerCase()) &&
      /\b(noindex|none)\b/i.test(attr(el, "content") ?? ""),
  );
  let other: { url: URL; anchor: string; rel: LinkEvidence["rel"] } | null = null;
  for (const el of byTag(document, "a")) {
    let url: URL;
    try {
      url = new URL(attr(el, "href") ?? "", base);
    } catch {
      continue;
    }
    const host = /^https?:$/.test(url.protocol) ? bareHost(url.href) : null;
    if (!host || !clientHosts.includes(host)) continue;
    const rel = (attr(el, "rel") ?? "").toLowerCase().split(/[\s,]+/);
    const link = {
      url,
      anchor: strangersText(text([el]), 200) ?? "",
      rel: REL.filter((value) => rel.includes(value)),
    };
    if (wanted === null || normalizePageKey(url.pathname) === wanted)
      return { link, onTarget: true, noindex };
    other ??= link;
  }
  return { link: other, onTarget: false, noindex };
}

/**
 * Read one page of another site for a link to the client.
 *
 * `target` is the client's page as a path, or null when no page was meant and any will do. `clientHosts` are bare hosts. Redirects are
 * followed inside the page's own site; one that leaves it is `unverifiable`, because
 * another site's page says nothing about this one.
 */
export async function readLink(
  input: { pageUrl: string; clientHosts: readonly string[]; target: string | null; now: Date },
  policy: Omit<OutboundPolicy, "allowedHosts"> = {},
): Promise<LinkReading> {
  const { pageUrl, clientHosts, target, now } = input;
  const seen = { page: pageUrl, checked_at: now.toISOString() };
  const unknown = (reason: string): LinkReading => ({
    state: "unverifiable",
    evidence: { ...seen, reason },
  });
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return unknown("not_a_page_address");
  }
  // The guard refuses plain http. The same page is asked for over https.
  if (page.protocol === "http:" && !policy.allowLoopback) page.protocol = "https:";
  const site = bareHost(page.href) ?? page.hostname.toLowerCase();
  const allowedHosts = new Set([site, `www.${site}`, page.hostname.toLowerCase()]);
  const get = (url: string) =>
    guardedFetch(
      url,
      {
        headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain" },
        redirect: "follow",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      { ...policy, allowedHosts },
    );
  try {
    const robots = await get(new URL("/robots.txt", page).href);
    // Google's reading of the standard: a server error or "too many requests" means
    // "do not crawl", and a missing file means that nothing is forbidden.
    if (robots.status >= 500 || robots.status === 429) {
      await robots.body?.cancel();
      return unknown("robots_unavailable");
    }
    if (robots.ok) {
      const rules = await bodyWithin(robots, MAX_ROBOTS_BYTES);
      if (rules === null) return unknown("robots_unreadable");
      if (!isPathAllowed(parseRobots(rules), USER_AGENT, page.pathname + page.search))
        return unknown("robots_disallow");
    } else await robots.body?.cancel();

    const response = await get(page.href);
    // Gone is an answer. A refusal or a server error is not.
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel();
      return { state: "missing", evidence: { ...seen, reason: `http_${response.status}` } };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return unknown(`http_${response.status}`);
    }
    if (!/\bhtml\b/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      return unknown("not_html");
    }
    const html = await bodyWithin(response, MAX_BYTES);
    if (html === null) return unknown("page_too_large");
    const { link, onTarget, noindex } = findLink(
      html,
      response.url || page.href,
      clientHosts,
      target,
    );
    if (!link) return { state: "missing", evidence: { ...seen, reason: "no_link" } };
    return {
      state: onTarget ? "live" : "wrong_target",
      evidence: {
        ...seen,
        href: `${link.url.origin}${link.url.pathname}`,
        anchor: link.anchor,
        rel: link.rel,
        noindex,
      },
    };
  } catch (error) {
    // The class only: a message can carry an address or what a server answered.
    return unknown(error instanceof Error ? error.name : "unreadable");
  }
}

/** Misses in a row after which a link that was there counts as lost. */
export const MISSES_TO_LOSE = 2;

export interface StoredLink {
  readonly linkState: string | null;
  readonly linkEvidence: unknown;
  readonly linkFirstSeen: Date | null;
  readonly linkLastSeen: Date | null;
}

export interface LinkUpdate {
  readonly linkState: LinkState;
  readonly linkEvidence: LinkEvidence;
  readonly linkFirstSeen: Date | null;
  readonly linkLastSeen: Date | null;
  readonly linkCheckedAt: Date;
}

/**
 * A stored link after another reading. A check that could not read the page changes
 * nothing about what was seen before, and one miss keeps a link live: pages are edited,
 * cached and briefly broken.
 */
export function nextLink(stored: StoredLink, { state, evidence }: LinkReading): LinkUpdate {
  const at = new Date(evidence.checked_at);
  const { linkFirstSeen, linkLastSeen } = stored;
  const before = (stored.linkEvidence ?? {}) as Partial<LinkEvidence>;
  if (state === "live") {
    // Back after it was lost: seen again, and first seen when it first was.
    return {
      linkState: "live",
      linkEvidence: evidence,
      linkFirstSeen: linkFirstSeen ?? at,
      linkLastSeen: at,
      linkCheckedAt: at,
    };
  }
  const kept = { linkFirstSeen, linkLastSeen, linkCheckedAt: at };
  const wasLive = stored.linkState === "live";
  if (state === "unverifiable") {
    return stored.linkState === null || stored.linkState === "unverifiable"
      ? { ...kept, linkState: "unverifiable", linkEvidence: evidence }
      : {
          ...kept,
          linkState: stored.linkState as LinkState,
          linkEvidence: { ...before, ...{ page: evidence.page, checked_at: evidence.checked_at } },
        };
  }
  if (!linkFirstSeen) return { ...kept, linkState: state, linkEvidence: evidence };
  const misses = (before.misses ?? 0) + 1;
  return misses >= MISSES_TO_LOSE || !wasLive
    ? { ...kept, linkState: "lost", linkEvidence: { ...evidence, misses } }
    : { ...kept, linkState: "live", linkEvidence: { ...before, ...evidence, misses } };
}
