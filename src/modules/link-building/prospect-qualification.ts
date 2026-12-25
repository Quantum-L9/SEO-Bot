/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * What makes another site a link prospect, decided from what was observed of it. Pure.
 *
 * A backlink row says that a page links to a competitor. It does not say that its site
 * would ever link to the client, so each reason to doubt it is kept with the row:
 * `rejected` for a reason that settles it, `needs_review` for a question nobody
 * answered, `needs_resource` when the client has no page worth linking to. An unknown
 * is never filed as a "guest post".
 *
 * Titles and anchors were written by strangers. They are compared as words and shown as
 * text, and never decide anything by what they ask for.
 */

import { boundedUntrustedText } from "@quantum-l9/bot-interop";
import { queryTerms } from "../../build-intelligence/content-duplication.js";
import { bareHost } from "../../services/client-host.js";

export type LinkTactic =
  | "guest_post"
  | "broken_link"
  | "unlinked_mention"
  | "resource_page"
  | "citation"
  | "content_syndication"
  | "haro_response";

export type ProspectStatus =
  /** The column's default. No code leaves a row here. */
  | "discovered"
  /** The site already links to the client. */
  | "existing_link"
  | "rejected"
  /** Nobody could judge it. The next run tries again. */
  | "needs_review"
  /** Relevant, and the client has no page it would link to. */
  | "needs_resource"
  | "needs_email"
  /** Qualified, with a page and a contact. */
  | "ready"
  /** A draft was prepared. Nothing was sent. */
  | "outreach_queued"
  | "suppressed";

export type ContactLookup = "found" | "none_found" | "lookup_failed" | "not_looked_up";

/** `link_prospects.qualification`. */
export interface ProspectQualification {
  /** Why the row has its status, when that is not plain from the status. */
  readonly reason?: string;
  readonly source: "dataforseo_backlinks";
  readonly competitor: string;
  readonly observed_at: string;
  readonly page_title: string | null;
  readonly anchor: string | null;
  readonly spam_score: number | null;
  readonly page_external_links: number | null;
  /** Topic words the prospect's page shares with the client page it was matched with. */
  readonly shared_terms?: readonly string[];
  readonly contact?: ContactLookup;
  readonly contact_checked_at?: string;
}

/** Lowest domain rating, 0–100, worth a look. */
export const MIN_DOMAIN_RATING = 20;
/** Lowest relevance the model may give a kept prospect. */
export const MIN_RELEVANCE = 0.3;
/** The provider's spam score, 0–100, above which a site is no editor. */
const MAX_SPAM_SCORE = 50;
/** A page with more links out than this lists links; it does not recommend them. */
const MAX_PAGE_LINKS = 300;
/** Topic words two pages must share. One word in common is a coincidence. */
const MIN_SHARED_TERMS = 2;

const TEXT_LIMIT = 300;

/** One referring page, read from the provider's row. */
export interface BacklinkCandidate {
  readonly domain: string;
  readonly url: string;
  readonly domainRating: number;
  readonly title: string | null;
  readonly anchor: string | null;
  readonly aroundLink: string | null;
  readonly spamScore: number | null;
  readonly pageExternalLinks: number | null;
  readonly pageStatus: number | null;
  readonly isBroken: boolean;
  readonly competitor: string;
}

/**
 * A stranger's text on one line, without control characters and cut on a whole character:
 * the database refuses a NUL and half an emoji, and the row with it.
 */
export function strangersText(value: unknown, limit = TEXT_LIMIT): string | null {
  if (typeof value !== "string") return null;
  const { text: cut } = boundedUntrustedText(value.replace(/\s+/g, " ").trim(), limit);
  return cut.trim() === "" ? null : cut;
}
/** Only text is text: an object would be stored as "[object Object]". */
const text = (value: unknown) => strangersText(value);
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * The candidate a provider row describes, or null when it names no public https or http
 * page, or no rating. The site is read from the page's own address and must agree with
 * the domain the provider names.
 */
export function candidateFrom(
  item: Record<string, unknown>,
  competitor: string,
): BacklinkCandidate | null {
  const url = typeof item.url_from === "string" ? item.url_from.trim() : "";
  if (!/^https?:\/\//i.test(url) || url.length > 2_000 || item.domain_from_is_ip === true)
    return null;
  const domain = bareHost(url);
  const named = typeof item.domain_from === "string" ? bareHost(item.domain_from) : null;
  const rating = num(item.domain_from_rank);
  if (!domain || named !== domain || rating === null) return null;
  return {
    domain,
    url,
    domainRating: Math.round(rating),
    title: text(item.page_from_title),
    anchor: text(item.anchor),
    aroundLink: text([item.text_pre, item.text_post].filter(Boolean).join(" ")),
    spamScore: num(item.backlink_spam_score),
    pageExternalLinks: num(item.page_from_external_links),
    pageStatus: num(item.page_from_status_code),
    isBroken: item.is_broken === true,
    competitor,
  };
}

/** Whether `host` is one of `hosts` or below one. `bestroof.com` is not `roof.com`. */
export function isHostOf(host: string, hosts: readonly string[]): boolean {
  return hosts.some((own) => host === own || host.endsWith(`.${own}`));
}

/** What settles a candidate without asking anyone, or null. */
export function rejectionOf(candidate: BacklinkCandidate): string | null {
  if (candidate.pageStatus !== null && candidate.pageStatus >= 400) return "page_gone";
  if ((candidate.spamScore ?? 0) > MAX_SPAM_SCORE) return "spam_score";
  if ((candidate.pageExternalLinks ?? 0) > MAX_PAGE_LINKS) return "link_list";
  return null;
}

/** How to approach the site, when the page says so. Null when it does not. */
export function tacticOf(candidate: BacklinkCandidate): LinkTactic | null {
  // First: a link that leads nowhere is a reason to write, whatever page it is on.
  if (candidate.isBroken) return "broken_link";
  const { pathname } = new URL(candidate.url);
  const path = pathname.toLowerCase();
  if (/\/(resources?|links|tools)(\/|$|[-_.])/.test(path)) return "resource_page";
  if (/\/(write-for-us|guest-posts?|contribute|contributors?)(\/|$|[-_.])/.test(path))
    return "guest_post";
  return null;
}

/** A model's relevance answer as a number from 0 to 1, or null when it is not one. */
export function relevanceFrom(answer: unknown): number | null {
  const score = num((answer as { score?: unknown } | null)?.score);
  return score !== null && score >= 0 && score <= 1 ? score : null;
}

/** One page of the client that a site could link to. */
export interface LinkablePage {
  readonly path: string;
  readonly terms: ReadonlySet<string>;
}

interface PageSource {
  readonly path: string;
  readonly indexable: boolean;
}

/**
 * The client's declared, indexable pages with the words that say what each is about: its
 * address and the keywords declared for it. The site spec declares no titles. The home page is left out,
 * because it is about the business and not about a subject.
 */
export function linkablePages(
  pages: readonly PageSource[],
  targetKeywords: unknown,
): LinkablePage[] {
  const keywords = (Array.isArray(targetKeywords) ? targetKeywords : []) as Array<{
    keyword?: unknown;
    targetPage?: unknown;
  } | null>;
  return pages
    .filter((page) => page.indexable && page.path !== "/")
    .map((page) => ({
      path: page.path,
      terms: queryTerms(
        [
          page.path.replace(/[/_-]+/g, " "),
          ...keywords
            .filter((entry) => entry?.targetPage === page.path)
            .map((entry) => (typeof entry?.keyword === "string" ? entry.keyword : "")),
        ].join(" "),
      ),
    }));
}

/** What the prospect's page is about, in words. */
export function topicOf(candidate: Pick<BacklinkCandidate, "title" | "anchor">): Set<string> {
  return queryTerms([candidate.title, candidate.anchor].filter(Boolean).join(" "));
}

/** The client page that shares most of the prospect's topic, or null when none does enough. */
export function pageFor(
  topic: ReadonlySet<string>,
  pages: readonly LinkablePage[],
): { path: string; shared: string[] } | null {
  let best: { path: string; shared: string[] } | null = null;
  for (const { path, terms } of pages) {
    const shared = [...topic].filter((term) => terms.has(term)).sort();
    if (shared.length >= MIN_SHARED_TERMS && shared.length > (best?.shared.length ?? 0))
      best = { path, shared };
  }
  return best;
}

export function qualificationOf(
  candidate: BacklinkCandidate,
  observedAt: Date,
  more: Partial<ProspectQualification> = {},
): ProspectQualification {
  return {
    source: "dataforseo_backlinks",
    competitor: candidate.competitor,
    observed_at: observedAt.toISOString(),
    page_title: candidate.title,
    anchor: candidate.anchor,
    spam_score: candidate.spamScore,
    page_external_links: candidate.pageExternalLinks,
    ...more,
  };
}

/**
 * Who must not be written to, from `clients.config.outreach.suppressed`: a list of
 * domains and e-mail addresses the operator keeps. A domain covers the hosts below it
 * and every address at it. An entry that is neither is ignored.
 */
export interface SuppressionList {
  covers(domain: string | null, email: string | null): boolean;
}

export function suppressionList(clientConfig: unknown): SuppressionList {
  const { outreach } = (clientConfig ?? {}) as { outreach?: { suppressed?: unknown } | null };
  const entries = Array.isArray(outreach?.suppressed) ? outreach.suppressed : [];
  const emails = new Set<string>();
  const domains: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const value = entry.trim().toLowerCase();
    if (value.includes("@")) emails.add(value);
    else {
      const host = bareHost(value);
      if (host) domains.push(host);
    }
  }
  return {
    covers(domain, email) {
      const address = email?.trim().toLowerCase() ?? null;
      const at = address ? bareHost(address.slice(address.lastIndexOf("@") + 1)) : null;
      return (
        (address !== null && emails.has(address)) ||
        (domain !== null && isHostOf(domain, domains)) ||
        (at !== null && isHostOf(at, domains))
      );
    },
  };
}
