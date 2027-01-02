/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Per-client switches and targets of the search measurement jobs. Both
 * switches live beside the discoverability capabilities, in
 * `clientConfig.discoverability.capabilities`, and follow the same rule: off
 * unless exactly `true`. Registration merges that object, so an operator's
 * switch survives a redeploy.
 */

import { bareHost } from "../../services/client-host.js";
import {
  capabilityEnabled,
  type DiscoverabilityCapability,
  monitoringTargetFromClient,
} from "../web-vitals/discoverability-site-spec.js";

export const SEARCH_PERFORMANCE_CAPABILITY = "search_performance";
export const REFERRING_DOMAINS_CAPABILITY = "referring_domains";

export type MeasurementCapability =
  | typeof SEARCH_PERFORMANCE_CAPABILITY
  | typeof REFERRING_DOMAINS_CAPABILITY;

/**
 * The capability record accepts any name; the union in web-vitals lists only
 * the discoverability jobs' own. This is the one place the two are bridged.
 */
export const asDiscoverabilityCapability = (name: MeasurementCapability) =>
  name as string as DiscoverabilityCapability;

export function measurementEnabled(clientConfig: unknown, name: MeasurementCapability): boolean {
  return capabilityEnabled(clientConfig, asDiscoverabilityCapability(name));
}

function propertyOf(block: unknown): string | null {
  const value = (block as { search_console_property?: unknown } | null | undefined)
    ?.search_console_property;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The Google Workspace user whose read access a client's job uses, or null for the service
 * account itself. Only the operator's own block counts, never a site spec. The user must be
 * of the client's own domain: the one service account serves every client, and an
 * administrator of one domain can authorize it for that domain's users only.
 */
export function searchConsoleReader(
  clientDomain: string,
  clientConfig: unknown,
): { reader: string | null } | { refused: string } {
  const block = (clientConfig as { discoverability?: unknown } | null | undefined)?.discoverability;
  const value = (block as { search_console_reader?: unknown } | null | undefined)
    ?.search_console_reader;
  if (value === undefined || value === null || value === "") return { reader: null };
  const own = bareHost(clientDomain);
  const at = typeof value === "string" ? /^[^\s@]+@([^\s@]+)$/.exec(value) : null;
  return own !== null && at?.[1]?.toLowerCase() === own
    ? { reader: value as string }
    : { refused: "the reading account is not of the client's own domain" };
}

/**
 * The client's Search Console property: the operator's
 * `discoverability.search_console_property`, else the site spec's, else the
 * URL-prefix property of the production origin (the submission default).
 * This only picks the name; property-ownership.ts decides whether it is theirs.
 */
export function searchConsoleProperty(clientDomain: string, clientConfig: unknown): string {
  const block = (clientConfig as { discoverability?: unknown } | null | undefined)?.discoverability;
  const spec = (block as { site_spec?: unknown } | null | undefined)?.site_spec;
  return (
    propertyOf(block) ??
    propertyOf(spec) ??
    `${monitoringTargetFromClient(clientDomain, clientConfig).productionOrigin}/`
  );
}
