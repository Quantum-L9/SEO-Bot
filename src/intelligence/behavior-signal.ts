/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Landing Without Action (ADR-0016, ADR-0028)
 *
 * People arrive from Google on this page and, far more often than on the client's
 * other landing pages, do nothing: no CTA click, no form attempt.
 *
 * It is judged on what visitors did, not on how long they stayed or whether they left.
 * Someone who reads an answer and goes, or calls from the page, did not fail. Neither
 * is an action a lead: it is a click or a submit the browser saw.
 *
 * The other landing pages are the measure, because an action rate that is normal for
 * one trade is terrible for another. When no page of the site has an action at all, the
 * likelier cause is tracking, and nothing is said about any page.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { sql } from "drizzle-orm";
import type { SignalExtractor } from "./signal-extractor.js";
import { normalizePageKey, type SignalCandidate, signalFingerprint } from "./types.js";

/** The channel both the finding and the measurement of its fix are about. */
export const ORGANIC_CHANNEL = "Organic Search";

const WINDOW_DAYS = 28;
/** Sessions that landed on the page. */
const MIN_LANDINGS = 100;
/** Actions the page would have had at the others' rate, at least. Fewer is chance. */
const MIN_EXPECTED_ACTIONS = 5;

const count = (value: unknown): number | null => {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

export const landingWithoutActionExtractor: SignalExtractor = {
  signalType: "landing_without_action",
  description: "Pages people reach from Google and leave without a CTA click or form attempt.",
  query: (clientId) => sql`
    WITH segments AS (
      SELECT pe.page_path, pe.measured_on, segment ->> 'device' AS device,
             (segment ->> 'sessions')::int AS sessions, (segment ->> 'acted')::int AS acted
      FROM page_engagement pe
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(pe.landings) = 'array' THEN pe.landings ELSE '[]'::jsonb END
      ) AS segment
      WHERE pe.client_id = ${clientId}::uuid
        AND pe.measured_on >= current_date - ${WINDOW_DAYS}::int
        AND segment ->> 'channel' = ${ORGANIC_CHANNEL}
    ),
    devices AS (
      SELECT page_path, coalesce(device, 'unknown') AS device,
             sum(sessions) AS sessions, sum(acted) AS acted
      FROM segments GROUP BY 1, 2
    ),
    pages AS (
      SELECT page_path, sum(sessions)::float8 AS sessions, sum(acted)::float8 AS acted,
             jsonb_agg(jsonb_build_object('device', device, 'sessions', sessions, 'acted', acted)
                       ORDER BY sessions DESC, device) AS by_device
      FROM devices GROUP BY 1
    )
    SELECT p.*,
           (SELECT sum(o.sessions) FROM pages o WHERE o.page_path <> p.page_path) AS peer_sessions,
           (SELECT sum(o.acted) FROM pages o WHERE o.page_path <> p.page_path) AS peer_acted,
           (SELECT min(measured_on)::text FROM segments) AS window_start,
           (SELECT max(measured_on)::text FROM segments) AS window_end
    FROM pages p
    WHERE p.sessions >= ${MIN_LANDINGS}
    ORDER BY p.sessions DESC
    LIMIT 50
  `,
  mapRow: (row, clientId): SignalCandidate | null => {
    const page = typeof row.page_path === "string" ? normalizePageKey(row.page_path) : null;
    const [sessions, acted, peerSessions, peerActed] = [
      count(row.sessions),
      count(row.acted),
      count(row.peer_sessions),
      count(row.peer_acted),
    ];
    if (!page || sessions === null || acted === null || !peerSessions || !peerActed) return null;
    if (sessions < MIN_LANDINGS || peerSessions < MIN_LANDINGS) return null;
    const rate = acted / sessions;
    const peerRate = peerActed / peerSessions;
    if (rate >= peerRate / 2 || sessions * peerRate < MIN_EXPECTED_ACTIONS) return null;
    return {
      clientId,
      signalType: "landing_without_action",
      entityType: "page",
      entityId: page,
      severity: sessions * peerRate - acted >= 25 ? "high" : "medium",
      confidence: sessions >= 500 ? 0.85 : 0.7,
      evidence: {
        page_path: page,
        source: "posthog",
        channel: ORGANIC_CHANNEL,
        sessions,
        acted,
        action_rate: rate,
        peer_action_rate: peerRate,
        by_device: Array.isArray(row.by_device) ? row.by_device : [],
        window_start: row.window_start ?? null,
        window_end: row.window_end ?? null,
      },
      fingerprint: signalFingerprint(clientId, "landing_without_action", page),
      groupKey: `action:${page}`,
    };
  },
};

/** The finding as an operator reads it, with its numbers and what they do not say. */
export function describeLandingSignal({ evidence: e }: SignalCandidate): string {
  const rate = (value: unknown) => `${(Number(value) * 100).toFixed(1)}%`;
  const devices = (e.by_device as Array<{ device: string; sessions: number; acted: number }>)
    .map((part) => `${part.device} ${part.acted} of ${part.sessions}`)
    .join(", ");
  return (
    `${String(e.acted)} of ${String(e.sessions)} visits that started here from Google clicked a CTA ` +
    `or tried a form (${rate(e.action_rate)}), against ${rate(e.peer_action_rate)} on this site's ` +
    `other landing pages.${devices ? ` By device: ${devices}.` : ""} PostHog, ` +
    `${String(e.window_start)} to ${String(e.window_end)}. Calls dialled by hand and forms inside ` +
    `another site's frame are not seen.`
  );
}
