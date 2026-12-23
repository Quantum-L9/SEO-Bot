/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Lead form submit attempts for one client and period, read from PostHog.
 *
 * Only the canonical `lead_form_submitted` event is counted. Website-Bot also
 * sends the legacy alias (POSTHOG_LEGACY_EVENT_ALIASES) for the same submit, so
 * counting both would double every attempt.
 *
 * Clients may share a PostHog project, so every query is filtered to the
 * client's own host (`$host`, captured by posthog-js on every event). All values
 * travel in the query's `values` map, which PostHog binds as constants to the
 * `{placeholder}`s (HogQLQuery.values in PostHog's query schema; endpoint and
 * key scope: posthog.com/docs/api/queries, retrieved 2026-12-23).
 *
 * Pageviews are counted beside the attempts: zero attempts on a host that sends
 * pageviews is a real zero, zero on a silent host is unproven tracking.
 */

import axios from "axios";
import { POSTHOG_EVENTS } from "../../contracts/posthog_events.js";
import { createModuleLogger } from "../../core/logger.js";
import { resolvePostHogQueryApiKey } from "../../core/posthog-auth.js";
import { bareHost } from "../../services/client-host.js";

const logger = createModuleLogger("lead-attempts");

export type LeadAttemptsReading =
  | { status: "ok"; attempts: number; pageviews: number; host: string }
  | {
      status: "no_data";
      reason:
        | "project_not_mapped"
        | "query_key_missing"
        | "host_unknown"
        | "query_failed"
        | "no_events";
    };

export const LEAD_ATTEMPTS_QUERY = `
  SELECT
    countIf(event = {lead_event}) AS attempts,
    countIf(event = {pageview_event}) AS pageviews
  FROM events
  WHERE event IN ({lead_event}, {pageview_event})
    AND lower(properties.$host) IN ({host}, {www_host})
    AND timestamp >= fromUnixTimestamp({from_unix})
    AND timestamp < fromUnixTimestamp({to_unix})
  LIMIT 1
`;

type Post = (
  url: string,
  body: unknown,
  options: { headers: Record<string, string>; timeout: number },
) => Promise<{ data: unknown }>;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

export async function readLeadFormAttempts(
  input: {
    posthogProjectId: string | null;
    posthogApiKey: string | null;
    domain: string;
    period: { from: Date; to: Date };
  },
  deps: { baseUrl: string; personalApiKey: string; post?: Post },
): Promise<LeadAttemptsReading> {
  const noData = (
    reason: Extract<LeadAttemptsReading, { status: "no_data" }>["reason"],
  ): LeadAttemptsReading => ({ status: "no_data", reason });

  const projectId = input.posthogProjectId?.trim();
  if (!projectId) return noData("project_not_mapped");
  const key = resolvePostHogQueryApiKey(input.posthogApiKey, deps.personalApiKey)?.trim();
  if (!key) return noData("query_key_missing");
  const host = bareHost(input.domain);
  if (!host) return noData("host_unknown");

  const post: Post = deps.post ?? ((url, body, options) => axios.post(url, body, options));
  let row: unknown;
  try {
    const { data } = await post(
      `${deps.baseUrl.replace(/\/$/, "")}/api/projects/${encodeURIComponent(projectId)}/query/`,
      {
        query: {
          kind: "HogQLQuery",
          query: LEAD_ATTEMPTS_QUERY,
          values: {
            lead_event: POSTHOG_EVENTS.LEAD_FORM_SUBMITTED,
            pageview_event: POSTHOG_EVENTS.PAGEVIEW,
            host,
            www_host: `www.${host}`,
            from_unix: Math.floor(input.period.from.getTime() / 1000),
            to_unix: Math.floor(input.period.to.getTime() / 1000),
          },
        },
      },
      { headers: { Authorization: `Bearer ${key}` }, timeout: 30_000 },
    );
    row = (data as { results?: unknown[] } | null)?.results?.[0];
  } catch (error) {
    // Status or transport code only: an axios error object carries the headers.
    const failure = axios.isAxiosError(error)
      ? (error.response?.status ?? error.code ?? "network")
      : "unknown";
    logger.error({ host, failure }, "PostHog lead attempts query failed");
    return noData("query_failed");
  }
  const [attempts, pageviews] = Array.isArray(row) ? row : [];
  if (!isCount(attempts) || !isCount(pageviews)) {
    logger.error({ host, failure: "unreadable_result" }, "PostHog lead attempts query failed");
    return noData("query_failed");
  }
  if (attempts === 0 && pageviews === 0) return noData("no_events");
  return { status: "ok", attempts, pageviews, host };
}
