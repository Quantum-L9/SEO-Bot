/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * `page_engagement.avg_scroll_depth` is a percent, 0–100: the shared contract
 * (bot-interop posthog-events) sends `scroll_depth` as an integer percent and
 * pull-engagement stores its average unchanged. The stored unit stays a percent
 * because the reporting view and the intelligence evidence pass it through;
 * every comparison against a 0–1 threshold goes through here, once.
 */
export function scrollFraction(storedPercent: number | null): number | null {
  return storedPercent === null ? null : storedPercent / 100;
}

/** PostHog's average for a page with no scroll event is null, not a depth of 0. */
export function measuredScrollPercent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
