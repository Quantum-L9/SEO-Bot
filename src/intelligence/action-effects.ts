/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Who Makes an Action Take Effect (ADR-0016, ADR-0021)
 *
 * THE one place that answers "what has to happen before this action is done?".
 *
 * SEO-Bot plans actions; it carries none of them out. There are two kinds:
 *
 *   - A SITE CHANGE (a title, an FAQ block, a schema injection) takes effect when
 *     Website-Bot ships a release that contains it — not when the execution
 *     policy allowed it and not when an operator approved it. Measuring from
 *     either of those instants compares noise with noise and then promotes the
 *     verdict into governed memory.
 *   - An OFF-SITE action (mail, submissions, syndication, disavow files) never
 *     passes through a site release, and no code here performs one either:
 *     `links:process-outreach` drafts pitches and sends none. Nothing records it
 *     as done, so it stays approved and unmeasured. Code that really performs one
 *     must record that itself before a row may read as executed.
 *
 * The names are keys of the execution policy's taxonomy
 * (`src/core/execution-policy.ts`). Only the off-site ones are listed: everything
 * else — including an action nobody has classified yet — counts as a site change.
 * Either way an action without a confirmed release is never measured, so a wrong
 * guess costs a missing measurement and not a false one.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

/** Actions whose effect does not pass through a release of the client's site. */
export const OFF_SITE_ACTIONS: ReadonlySet<string> = new Set([
  "outreach_email_send",
  "guest_post_pitch",
  "haro_response",
  "citation_submission",
  "directory_submission",
  "content_syndication",
  "social_post_publish",
  "backlink_disavow",
  "disavow_link",
]);

/**
 * Whether a record was logged as proposal-only (`metadata.proposalOnly`): surpass
 * plans, and this plane's own site changes. Such a record is a site change by
 * declaration, whatever its action is called.
 */
export function isProposalOnly(metadata: unknown): boolean {
  return (metadata as { proposalOnly?: unknown } | null | undefined)?.proposalOnly === true;
}

/** Whether an action takes effect through a release of the client's site. */
export function requiresSiteRelease(action: string, metadata?: unknown): boolean {
  return isProposalOnly(metadata) || !OFF_SITE_ACTIONS.has(action);
}
