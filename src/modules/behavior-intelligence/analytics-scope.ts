/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Whose events a PostHog query may count, and with which key.
 *
 * Clients may share one PostHog project, so a project id alone names nobody: every
 * query is also filtered to the client's own hosts (`$host`, which posthog-js
 * captures on every event). They are the client's domain, its `www.` twin and the
 * aliases its site spec declares, compared whole. An alias that is another
 * registered client's host is left out, because a site spec must not be a way to
 * read someone else's numbers.
 *
 * The key is resolved the way every PostHog reader does it: a personal key on the
 * client row, else the shared one. A client without a key of its own is therefore
 * read with the shared key. Queries go to POSTHOG_API_URL and nowhere else; the
 * ingestion host in a Website-Bot handoff is never a query address.
 */

import type { schema } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import { resolvePostHogQueryApiKey } from "../../core/posthog-auth.js";
import { bareHost } from "../../services/client-host.js";
import { anotherClientOwnsHost, type HostClaim } from "../search-measurement/property-ownership.js";
import { monitoringTargetFromClient } from "../web-vitals/discoverability-site-spec.js";

const logger = createModuleLogger("analytics-scope");

type AnalyticsClient = Pick<
  typeof schema.clients.$inferSelect,
  "id" | "domain" | "config" | "posthogProjectId" | "posthogApiKey"
>;

export type AnalyticsScope =
  | {
      readonly status: "ok";
      readonly projectId: string;
      readonly queryKey: string;
      readonly hosts: readonly string[];
    }
  | {
      readonly status: "unavailable";
      readonly reason: "project_not_mapped" | "query_key_missing" | "host_unknown";
    };

/** An alias as `$host` carries it: lower case, no scheme, port or path. */
function aliasHost(alias: string): string | null {
  const bare = bareHost(alias);
  if (bare === null) return null;
  return /^([a-z][a-z0-9+.-]*:\/\/)?www\./i.test(alias.trim()) ? `www.${bare}` : bare;
}

export async function resolveAnalyticsScope(
  client: AnalyticsClient,
  personalApiKey: string,
  ownedByAnother: (claim: HostClaim) => Promise<boolean> = anotherClientOwnsHost,
): Promise<AnalyticsScope> {
  const projectId = client.posthogProjectId?.trim();
  if (!projectId) return { status: "unavailable", reason: "project_not_mapped" };
  const queryKey = resolvePostHogQueryApiKey(client.posthogApiKey, personalApiKey)?.trim();
  if (!queryKey) return { status: "unavailable", reason: "query_key_missing" };
  const own = bareHost(client.domain);
  if (!own) return { status: "unavailable", reason: "host_unknown" };

  const hosts = new Set([own, `www.${own}`]);
  const { hostAliases } = monitoringTargetFromClient(client.domain, client.config);
  for (const alias of hostAliases) {
    const host = aliasHost(alias);
    if (host === null || hosts.has(host)) continue;
    if (await ownedByAnother({ clientId: client.id, own, host, coversSubdomains: false })) {
      logger.warn(
        { clientId: client.id, host },
        "Declared alias is another client's host; ignored",
      );
      continue;
    }
    hosts.add(host);
  }
  return { status: "ok", projectId, queryKey, hosts: [...hosts] };
}

/**
 * The host condition of a HogQL query over `events`, and the values it binds.
 * One placeholder per host: PostHog binds each as a constant.
 */
export function hostFilter(hosts: readonly string[]): {
  sql: string;
  /** The hosts as placeholders, to compare another host expression with. */
  placeholders: string;
  values: Record<string, string>;
} {
  const values = Object.fromEntries(hosts.map((host, index) => [`host_${index}`, host]));
  const placeholders = Object.keys(values)
    .map((name) => `{${name}}`)
    .join(", ");
  return { sql: `lower(properties.$host) IN (${placeholders})`, placeholders, values };
}

/** The Query API address of a project (posthog.com/docs/api/queries). */
export function queryUrl(baseUrl: string, projectId: string): string {
  return `${baseUrl.replace(/\/$/, "")}/api/projects/${encodeURIComponent(projectId)}/query/`;
}
