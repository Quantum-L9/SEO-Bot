/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/** Which of a client's pages the vitals check measures, and at which address. */

import { routeClassForPath } from "@quantum-l9/bot-interop";
import {
  monitoringTargetFromClient,
  SiteSpecUnavailableError,
  siteSpecFromClient,
} from "./discoverability-site-spec.js";

/**
 * Pages per client that cost a provider call each. A page is one PageSpeed run
 * per device, which takes up to a minute, and one CrUX query per device.
 */
export const MAX_MONITORED_PAGES = 5;

const EDITORIAL = /^\/(blog|news|articles?|guides?|resources|insights)(\/|$)/i;
const ENQUIRY = /^\/(contact|quote|book|get-a-quote|request-a-quote)(\/|$)/i;

/** Lower is sooner: the home page, pages that sell, enquiry pages, reading, legal. */
function priority(path: string): number {
  if (path === "/") return 0;
  if (ENQUIRY.test(path)) return 2;
  if (EDITORIAL.test(path)) return 3;
  return routeClassForPath(path) === "utility" ? 4 : 1;
}

export interface VitalsTarget {
  /** Production origin, no trailing slash. */
  readonly origin: string;
  /** Pages to call a provider for, most commercial first. Always holds "/". */
  readonly pages: readonly string[];
  /** Every indexable page the site spec declares; null when it declares none. */
  readonly declared: ReadonlySet<string> | null;
}

/** A path without its trailing slash, so one page has one key. */
export function pagePath(path: string): string {
  return path.replace(/(.)\/+$/, "$1");
}

/** The stored address of a page. The home page is the bare origin, as it always was. */
export function pageUrl(origin: string, path: string): string {
  return path === "/" ? origin : `${origin}${path}`;
}

/**
 * Pages come from the site spec Website-Bot registered. A client without a valid
 * one is measured on its home page only.
 */
export function vitalsTarget(clientDomain: string, clientConfig: unknown): VitalsTarget {
  const origin = monitoringTargetFromClient(clientDomain, clientConfig).productionOrigin;
  let paths: string[] | null = null;
  try {
    paths = siteSpecFromClient(clientConfig)
      .pages.filter((page) => page.indexable)
      .map((page) => pagePath(page.path));
  } catch (error) {
    if (!(error instanceof SiteSpecUnavailableError)) throw error;
  }
  // sort() is stable, so pages of one priority keep the order the site declares.
  const pages = [...new Set(["/", ...(paths ?? [])])]
    .sort((a, b) => priority(a) - priority(b))
    .slice(0, MAX_MONITORED_PAGES);
  return { origin, pages, declared: paths ? new Set(["/", ...paths]) : null };
}
